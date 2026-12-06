import { isIP } from "node:net";
import nodemailer from "nodemailer";
import type { SmtpSecurity } from "@rampart/shared";
import { OutboundBlockedError, type OutboundGuard } from "./guard.ts";
import { OutboundError } from "./http.ts";

export interface SmtpMessage {
  host: string;
  port: number;
  security: SmtpSecurity;
  username?: string | undefined;
  password?: string | undefined;
  from: string;
  to: string[];
  subject: string;
  text: string;
  html: string;
  timeoutMs?: number;
}

/**
 * Send one email through the guard: the SMTP host is resolved and checked
 * like any outbound request, and nodemailer connects to that address (TLS
 * still verifies the certificate against the host name). Plain SMTP
 * (security "none") is only allowed to hosts on the private allowlist.
 */
export async function guardedSendMail(guard: OutboundGuard, msg: SmtpMessage): Promise<{ response: string }> {
  let addresses;
  try {
    addresses = await guard.resolve(msg.host, msg.port);
  } catch (error) {
    if (error instanceof OutboundBlockedError) throw new OutboundError(error.message, false);
    const code = (error as NodeJS.ErrnoException).code;
    throw new OutboundError(`Couldn't resolve ${msg.host}${code ? ` (${code})` : ""}`, true);
  }
  const target = addresses[0];
  if (!target) throw new OutboundError(`Couldn't resolve ${msg.host}`, true);
  if (msg.security === "none" && !addresses.every((a) => a.allowlisted)) {
    throw new OutboundError("Plain SMTP (no TLS) is only allowed to hosts on the private hosts allowlist: use TLS or STARTTLS", false);
  }
  const timeout = msg.timeoutMs ?? 15_000;
  const transport = nodemailer.createTransport({
    host: target.address,
    port: msg.port,
    secure: msg.security === "tls",
    requireTLS: msg.security === "starttls",
    ignoreTLS: msg.security === "none",
    ...(msg.username ? { auth: { user: msg.username, pass: msg.password ?? "" } } : {}),
    name: "rampart",
    tls: { ...(isIP(msg.host) ? {} : { servername: msg.host }), minVersion: "TLSv1.2", rejectUnauthorized: true },
    connectionTimeout: timeout,
    greetingTimeout: timeout,
    socketTimeout: timeout,
    disableFileAccess: true,
    disableUrlAccess: true,
    logger: false,
    debug: false,
  });
  try {
    const info = await transport.sendMail({ from: msg.from, to: msg.to, subject: msg.subject, text: msg.text, html: msg.html, disableFileAccess: true, disableUrlAccess: true });
    return { response: String(info.response ?? "") };
  } catch (error) {
    const e = error as { code?: string; responseCode?: number; message?: string };
    const smtpCode = typeof e.responseCode === "number" ? e.responseCode : null;
    // 4xx: try again later; 5xx and authentication errors: fix the settings.
    const retryable = smtpCode !== null ? smtpCode < 500 : e.code !== "EAUTH" && e.code !== "EENVELOPE" && e.code !== "ETLS";
    throw new OutboundError(`SMTP${smtpCode ? ` ${smtpCode}` : e.code ? ` ${e.code}` : ""}: ${(e.message ?? "send failed").slice(0, 300)}`, retryable);
  } finally {
    transport.close();
  }
}
