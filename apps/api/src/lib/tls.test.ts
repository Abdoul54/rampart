import { X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RENEW_BEFORE_DAYS, resolveTls, SELF_SIGNED_DAYS, TlsConfigError, watchTls } from "./tls.ts";
import { spkiPin } from "@rampart/tunnel";
import { createSelfSigned } from "./x509.ts";

const DAY = 86_400_000;
const NOW = new Date("2026-12-04T10:00:00Z");
const dir = () => join(mkdtempSync(join(tmpdir(), "rp-tls-")), "certs");

describe("resolveTls", () => {
  it("generates a self-signed certificate once (mode 600, folder 700), then reuses it", () => {
    const certsDir = dir();
    const first = resolveTls({ certsDir, names: ["nas.local"], now: () => NOW });
    expect(first).toMatchObject({ source: "self-signed", generated: true, certPath: join(certsDir, "self-signed.pem") });
    expect(statSync(first.keyPath).mode & 0o777).toBe(0o600);
    expect(statSync(first.certPath).mode & 0o777).toBe(0o600);
    expect(statSync(certsDir).mode & 0o777).toBe(0o700);
    expect(new X509Certificate(first.cert).checkHost("nas.local")).toBe("nas.local");
    expect(first.notAfter.getTime()).toBe(NOW.getTime() + SELF_SIGNED_DAYS * DAY);

    const again = resolveTls({ certsDir, names: ["other"], now: () => new Date(NOW.getTime() + 300 * DAY) });
    expect(again).toMatchObject({ source: "self-signed", generated: false, fingerprint256: first.fingerprint256 });
  });

  it("renews its own certificate when it has less than 30 days left", () => {
    const certsDir = dir();
    const first = resolveTls({ certsDir, names: ["localhost"], now: () => NOW });
    const later = new Date(first.notAfter.getTime() - (RENEW_BEFORE_DAYS - 1) * DAY);
    const renewed = resolveTls({ certsDir, names: ["localhost"], now: () => later });
    expect(renewed.generated).toBe(true);
    expect(renewed.fingerprint256).not.toBe(first.fingerprint256);
    // Same key: agents pin the public key, so a renewal doesn't cut them off.
    expect(renewed.spkiPin).toBe(first.spkiPin);
    expect(readFileSync(renewed.keyPath, "utf8")).toBe(first.key);
  });

  it("reports the certificate's public-key pin, as agents compute it", () => {
    const creds = resolveTls({ certsDir: dir(), names: ["localhost"], now: () => NOW });
    expect(creds.spkiPin).toMatch(/^sha256\/[A-Za-z0-9+/]{43}=$/);
    expect(creds.spkiPin).toBe(spkiPin(new X509Certificate(creds.cert)));
  });

  it("renews with a new key when the old one can't be reused", () => {
    const certsDir = dir();
    const first = resolveTls({ certsDir, names: ["localhost"], now: () => NOW });
    writeFileSync(first.keyPath, "not a key", { mode: 0o600 });
    const later = new Date(first.notAfter.getTime() - (RENEW_BEFORE_DAYS - 1) * DAY);
    const renewed = resolveTls({ certsDir, names: ["localhost"], now: () => later });
    expect(renewed.generated).toBe(true);
    expect(renewed.spkiPin).not.toBe(first.spkiPin);
  });

  it("prefers the admin's cert.pem + key.pem in the data folder, and never renews them", () => {
    const certsDir = dir();
    resolveTls({ certsDir, names: ["localhost"], now: () => NOW }); // a self-signed one exists too
    const mine = createSelfSigned({ names: ["rampart.example.com"], now: NOW, days: 10 });
    writeFileSync(join(certsDir, "cert.pem"), mine.certPem);
    writeFileSync(join(certsDir, "key.pem"), mine.keyPem);
    const used = resolveTls({ certsDir, names: ["localhost"], now: () => NOW });
    expect(used).toMatchObject({ source: "data", generated: false, cert: mine.certPem });
  });

  it("prefers RAMPART_TLS_CERT/KEY over everything", () => {
    const certsDir = dir();
    const mine = createSelfSigned({ names: ["env.example"], now: NOW, days: 10 });
    const base = mkdtempSync(join(tmpdir(), "rp-tls-env-"));
    writeFileSync(join(base, "c.pem"), mine.certPem);
    writeFileSync(join(base, "k.pem"), mine.keyPem);
    const used = resolveTls({ certsDir, certFile: join(base, "c.pem"), keyFile: join(base, "k.pem"), names: [], now: () => NOW });
    expect(used).toMatchObject({ source: "env", cert: mine.certPem });
  });

  it("refuses a supplied certificate that is half there, unreadable or doesn't match its key", () => {
    const certsDir = dir();
    resolveTls({ certsDir, names: ["localhost"], now: () => NOW });
    const a = createSelfSigned({ names: ["a.example"], now: NOW, days: 10 });
    const b = createSelfSigned({ names: ["b.example"], now: NOW, days: 10 });
    writeFileSync(join(certsDir, "cert.pem"), a.certPem);
    expect(() => resolveTls({ certsDir, names: [], now: () => NOW })).toThrow(/both cert.pem and key.pem/);
    writeFileSync(join(certsDir, "key.pem"), b.keyPem);
    expect(() => resolveTls({ certsDir, names: [], now: () => NOW })).toThrow(/doesn't match/);
    writeFileSync(join(certsDir, "cert.pem"), "not a certificate");
    expect(() => resolveTls({ certsDir, names: [], now: () => NOW })).toThrow(TlsConfigError);
    expect(() => resolveTls({ certsDir, certFile: "/nope.pem", names: [], now: () => NOW })).toThrow(/both RAMPART_TLS_CERT and RAMPART_TLS_KEY/);
  });

  it("serves TLS that a client trusting the generated certificate accepts, by name", async () => {
    const creds = resolveTls({ certsDir: dir(), names: ["localhost"] });
    const server = createServer({ key: creds.key, cert: creds.cert }, (_req, res) => res.end("ok"));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as AddressInfo;
    try {
      const get = (ca: string) =>
        new Promise<string>((resolve, reject) => {
          request({ host: "127.0.0.1", servername: "localhost", port, ca, path: "/" }, (res) => {
            let body = "";
            res.on("data", (d) => (body += d));
            res.on("end", () => resolve(body));
          })
            .on("error", reject)
            .end();
        });
      expect(await get(creds.cert)).toBe("ok");
      const stranger = createSelfSigned({ names: ["localhost"], now: new Date(), days: 1 });
      await expect(get(stranger.certPem)).rejects.toThrow(/self-signed|unable to verify|signature/i);
    } finally {
      server.close();
    }
  });
});

describe("watchTls", () => {
  it("applies a certificate the admin drops in, and reports a broken one without applying it", async () => {
    const certsDir = dir();
    const opts = { certsDir, names: ["localhost"], now: () => new Date() };
    const current = resolveTls(opts);
    const applied: string[] = [];
    const logs: string[] = [];
    const stop = watchTls(opts, current, (c) => applied.push(c.source), (l) => logs.push(l), 20);
    try {
      const mine = createSelfSigned({ names: ["rampart.example.com"], now: new Date(), days: 90 });
      writeFileSync(join(certsDir, "key.pem"), mine.keyPem);
      writeFileSync(join(certsDir, "cert.pem"), mine.certPem);
      await expect.poll(() => applied, { timeout: 2000 }).toEqual(["data"]);
      expect(logs.at(-1)).toMatch(/now serving your certificate/);
      writeFileSync(join(certsDir, "cert.pem"), "garbage");
      await expect.poll(() => logs.at(-1), { timeout: 2000 }).toMatch(/kept the current certificate/);
      expect(applied).toEqual(["data"]);
      expect(readFileSync(join(certsDir, "self-signed.pem"), "utf8")).toBe(current.cert);
    } finally {
      stop();
    }
  });
});
