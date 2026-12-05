import { createPrivateKey, X509Certificate } from "node:crypto";
import { describe, expect, it } from "vitest";
import { certificateNames, createSelfSigned } from "./x509.ts";

const NOW = new Date("2026-12-04T10:00:00Z");

describe("createSelfSigned", () => {
  const { certPem, keyPem } = createSelfSigned({ names: ["nas.local", "localhost", "192.168.1.20", "::1"], now: NOW, days: 397 });
  const cert = new X509Certificate(certPem);

  it("is a valid self-signed end-entity certificate for its key", () => {
    expect(cert.verify(cert.publicKey)).toBe(true);
    expect(cert.checkPrivateKey(createPrivateKey(keyPem))).toBe(true);
    expect(cert.ca).toBe(false);
    expect(cert.issuer).toBe(cert.subject);
    expect(cert.subject).toContain("CN=nas.local");
    expect(cert.publicKey.asymmetricKeyDetails?.namedCurve).toBe("prime256v1");
    expect(cert.keyUsage).toEqual(["1.3.6.1.5.5.7.3.1"]); // extended key usage: serverAuth
  });

  it("names every DNS name and IP (what browsers match)", () => {
    expect(cert.subjectAltName).toBe("DNS:nas.local, DNS:localhost, IP Address:192.168.1.20, IP Address:0:0:0:0:0:0:0:1");
    expect(cert.checkHost("nas.local")).toBe("nas.local");
    expect(cert.checkIP("192.168.1.20")).toBe("192.168.1.20");
    expect(cert.checkHost("evil.example")).toBeUndefined();
  });

  it("is valid from an hour before now for the given days", () => {
    expect(new Date(cert.validFrom).toISOString()).toBe("2026-12-04T09:00:00.000Z");
    expect(new Date(cert.validTo).toISOString()).toBe("2028-01-05T10:00:00.000Z");
  });

  it("uses a GeneralizedTime past 2049", () => {
    const late = new X509Certificate(createSelfSigned({ names: ["localhost"], now: new Date("2049-12-01T00:00:00Z"), days: 397 }).certPem);
    expect(new Date(late.validTo).getUTCFullYear()).toBe(2051);
  });

  it("gets a new key and serial every time", () => {
    const other = new X509Certificate(createSelfSigned({ names: ["localhost"], now: NOW, days: 1 }).certPem);
    expect(other.serialNumber).not.toBe(cert.serialNumber);
    expect(other.fingerprint256).not.toBe(cert.fingerprint256);
  });
});

describe("certificateNames", () => {
  it("de-duplicates, lower-cases, splits IPs and drops what isn't a name", () => {
    expect(certificateNames(["Host.Example", "host.example", "[::1]", "10.0.0.1", "", " ", "bad name", "-x"])).toEqual({
      dns: ["host.example"],
      ips: ["::1", "10.0.0.1"],
    });
    expect(() => createSelfSigned({ names: ["bad name"], now: NOW, days: 1 })).toThrow(/at least one name/);
  });
});
