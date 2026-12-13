import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject, randomBytes, sign } from "node:crypto";
import { isIP } from "node:net";

/**
 * A self-signed TLS server certificate, built with node:crypto only: an
 * ECDSA P-256 key, and the certificate encoded in DER by hand (RFC 5280).
 * Node can create keys and verify certificates but not issue them, and this
 * is a few dozen lines against a dependency (and its tree) in the image.
 *
 * The certificate is an end-entity one: basicConstraints CA:FALSE (Firefox
 * refuses a CA certificate used as a server certificate, even after the user
 * accepts it), extendedKeyUsage serverAuth, and the names in subjectAltName,
 * which is what browsers match (the CN is only a label). No keyUsage, so
 * OpenSSL still treats it as self-issued when it is used as its own trust
 * anchor (curl --cacert, NODE_EXTRA_CA_CERTS).
 */

// ---- DER (only what a certificate needs)

function length(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n]);
  const bytes: number[] = [];
  for (let v = n; v > 0; v = Math.floor(v / 256)) bytes.unshift(v & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
const tlv = (tag: number, ...content: Buffer[]): Buffer => {
  const body = Buffer.concat(content);
  return Buffer.concat([Buffer.from([tag]), length(body.length), body]);
};
const seq = (...items: Buffer[]) => tlv(0x30, ...items);
const set = (...items: Buffer[]) => tlv(0x31, ...items);
const explicit = (n: number, content: Buffer) => tlv(0xa0 + n, content);
const octets = (b: Buffer) => tlv(0x04, b);
const bool = (v: boolean) => tlv(0x01, Buffer.from([v ? 0xff : 0x00]));
const utf8 = (s: string) => tlv(0x0c, Buffer.from(s, "utf8"));
const bitString = (b: Buffer) => tlv(0x03, Buffer.from([0]), b);

/** A non-negative INTEGER from big-endian bytes (minimal, with a 0x00 when the top bit is set). */
function unsigned(bytes: Buffer): Buffer {
  let i = 0;
  while (i < bytes.length - 1 && bytes[i] === 0) i++;
  const trimmed = bytes.subarray(i);
  return tlv(0x02, (trimmed[0] ?? 0) & 0x80 ? Buffer.concat([Buffer.from([0]), trimmed]) : trimmed);
}

function oid(dotted: string): Buffer {
  const [a = 0, b = 0, ...rest] = dotted.split(".").map(Number);
  const out = [40 * a + b];
  for (const n of rest) {
    const chunk: number[] = [n & 0x7f];
    for (let v = Math.floor(n / 128); v > 0; v = Math.floor(v / 128)) chunk.unshift((v & 0x7f) | 0x80);
    out.push(...chunk);
  }
  return tlv(0x06, Buffer.from(out));
}

/** UTCTime until 2049, GeneralizedTime after (RFC 5280 4.1.2.5). */
function time(d: Date): Buffer {
  const iso = d.toISOString(); // YYYY-MM-DDTHH:MM:SS.sssZ
  const digits = `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}Z`;
  return d.getUTCFullYear() < 2050 ? tlv(0x17, Buffer.from(digits.slice(2))) : tlv(0x18, Buffer.from(digits));
}

function ipBytes(ip: string): Buffer {
  if (isIP(ip) === 4) return Buffer.from(ip.split(".").map(Number));
  // IPv6: expand "::" then 8 groups of 16 bits.
  const [head = "", tail = ""] = ip.split("::");
  const h = head ? head.split(":") : [];
  const t = ip.includes("::") ? (tail ? tail.split(":") : []) : [];
  const groups = [...h, ...Array<string>(8 - h.length - t.length).fill("0"), ...t];
  return Buffer.concat(groups.map((g) => Buffer.from(g.padStart(4, "0"), "hex")));
}

// ---- Certificate

const OID = {
  ecdsaWithSha256: "1.2.840.10045.4.3.2",
  commonName: "2.5.4.3",
  organization: "2.5.4.10",
  subjectKeyIdentifier: "2.5.29.14",
  subjectAltName: "2.5.29.17",
  basicConstraints: "2.5.29.19",
  extKeyUsage: "2.5.29.37",
  serverAuth: "1.3.6.1.5.5.7.3.1",
};

const extension = (id: string, critical: boolean, value: Buffer) => seq(oid(id), ...(critical ? [bool(true)] : []), octets(value));

export interface SelfSignedOptions {
  /** DNS names and IP addresses the certificate is valid for (first one names it). */
  names: string[];
  now: Date;
  days: number;
  /** Keep this key (PKCS#8 PEM, ECDSA P-256): renewals do, so pinned agents keep trusting it. */
  privateKeyPem?: string;
}

export interface SelfSigned {
  certPem: string;
  keyPem: string;
}

/** Normalised, de-duplicated names: hostnames lower-cased, IPs as given, nothing empty. */
export function certificateNames(names: string[]): { dns: string[]; ips: string[] } {
  const dns = new Set<string>();
  const ips = new Set<string>();
  for (const raw of names) {
    const name = raw.trim().replace(/^\[|\]$/g, "");
    if (!name) continue;
    if (isIP(name)) ips.add(name);
    else if (/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i.test(name)) dns.add(name.toLowerCase());
  }
  return { dns: [...dns], ips: [...ips] };
}

export function createSelfSigned(opts: SelfSignedOptions): SelfSigned {
  const { dns, ips } = certificateNames(opts.names);
  if (!dns.length && !ips.length) throw new Error("a certificate needs at least one name");
  // Renewals keep the key (agents pin it); a new certificate gets a new one.
  let privateKey: KeyObject;
  if (opts.privateKeyPem) {
    privateKey = createPrivateKey(opts.privateKeyPem);
    if (privateKey.asymmetricKeyType !== "ec" || privateKey.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
      throw new Error("the key to reuse isn't an ECDSA P-256 key");
    }
  } else {
    privateKey = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey;
  }
  const publicKey = createPublicKey(privateKey);
  const spki = publicKey.export({ type: "spki", format: "der" });

  const serial = randomBytes(16);
  serial[0] = ((serial[0] ?? 0) & 0x7f) | 0x01; // positive, never zero
  const name = seq(
    set(seq(oid(OID.organization), utf8("Rampart"))),
    set(seq(oid(OID.commonName), utf8(dns[0] ?? ips[0] ?? "rampart"))),
  );
  const algorithm = seq(oid(OID.ecdsaWithSha256));
  // The subject public key's BIT STRING content, after the unused-bits byte (RFC 5280 4.2.1.2, method 1).
  const keyBits = spki.subarray(spki.length - 65);
  const san = seq(...dns.map((d) => tlv(0x82, Buffer.from(d, "ascii"))), ...ips.map((ip) => tlv(0x87, ipBytes(ip))));

  const notBefore = new Date(opts.now.getTime() - 60 * 60_000); // an hour of clock skew
  const notAfter = new Date(opts.now.getTime() + opts.days * 86_400_000);
  const tbs = seq(
    explicit(0, unsigned(Buffer.from([2]))), // v3
    unsigned(serial),
    algorithm,
    name,
    seq(time(notBefore), time(notAfter)),
    name,
    spki,
    explicit(
      3,
      seq(
        extension(OID.basicConstraints, true, seq()), // CA:FALSE
        extension(OID.extKeyUsage, false, seq(oid(OID.serverAuth))),
        extension(OID.subjectAltName, false, san),
        extension(OID.subjectKeyIdentifier, false, octets(createHash("sha1").update(keyBits).digest())),
      ),
    ),
  );
  const signature = sign("sha256", tbs, privateKey); // DER ECDSA-Sig-Value
  const der = seq(tbs, algorithm, bitString(signature));

  const pem = (label: string, body: Buffer) => `-----BEGIN ${label}-----\n${body.toString("base64").replace(/.{1,64}/g, "$&\n")}-----END ${label}-----\n`;
  return { certPem: pem("CERTIFICATE", der), keyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString() };
}
