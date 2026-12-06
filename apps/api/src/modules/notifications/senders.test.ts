import { createHmac, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer as createHttpServer, type Server } from "node:http";
import { createServer, type Server as NetServer } from "node:net";
import type { AddressInfo } from "node:net";
import type { NotificationPayload } from "@rampart/shared";
import { afterEach, describe, expect, it } from "vitest";
import { OutboundGuard } from "../../lib/outbound/guard.ts";
import { guardedRequest, type OutboundRequest, type OutboundResponse } from "../../lib/outbound/http.ts";
import { guardedSendMail, type SmtpMessage } from "../../lib/outbound/smtp.ts";
import { type Message, type OpenChannel, type Outbound, send, signWebhook, telegramText } from "./senders.ts";

const event = (over: Partial<NotificationPayload> = {}): NotificationPayload => ({
  id: "evt-1",
  type: "finding.new",
  severity: "critical",
  title: "2 new critical findings on prod",
  summary: "Posture found 2 new critical problems on prod.",
  lines: ["RP-C001 on shop/web", "RP-C003 on shop/db"],
  more: 0,
  environment: { id: "env-1", name: "prod" },
  link: "https://rampart.example/env/env-1/posture?severity=critical&status=open",
  occurredAt: "2026-12-01T12:00:00.000Z",
  data: { count: 2 },
  ...over,
});
const msg = (events = [event()], kind: Message["kind"] = "event"): Message => ({ id: "dlv-1", kind, events, sentAt: new Date("2026-12-01T12:00:00Z") });

/** Records the request, answers with `answer`. */
function capture(answer: OutboundResponse = { status: 200, headers: {}, body: "ok" }) {
  const requests: OutboundRequest[] = [];
  const mails: SmtpMessage[] = [];
  const outbound: Outbound = {
    request: async (r) => {
      requests.push(r);
      return answer;
    },
    sendMail: async (m) => {
      mails.push(m);
      return { response: "250" };
    },
  };
  return { outbound, requests, mails, body: () => JSON.parse(requests[0]?.body ?? "null") };
}

const ch = <T extends OpenChannel["type"]>(type: T, config: Record<string, unknown>, secrets: Record<string, string>) =>
  ({ id: "ch-1", type, name: "test", config, secrets }) as unknown as OpenChannel;

describe("webhook", () => {
  it("signs with HMAC-SHA256 over timestamp.body (test vector)", () => {
    expect(signWebhook("whsec_test", 1_700_000_000, '{"a":1}')).toBe("t=1700000000,v1=38877139021993b830af32feea6e18a8da83eb2f6e49ee50bd9e4cf4ca4d3789");
  });

  it("posts the versioned JSON to a real endpoint, and the receiver can verify it", async () => {
    let got: { headers: Record<string, unknown>; body: string } | null = null;
    const server: Server = createHttpServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        got = { headers: req.headers, body };
        res.end("ok");
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as AddressInfo).port;
    const key = `whsec_${randomBytes(18).toString("base64url")}`;
    try {
      const guard = new OutboundGuard({ allowlist: () => [], protectedTargets: () => [], testAllow: (a, p) => a === "127.0.0.1" && p === port });
      const outbound: Outbound = { request: (r) => guardedRequest(guard, r), sendMail: async () => ({ response: "" }) };
      const result = await send(ch("webhook", {}, { url: `http://127.0.0.1:${port}/hook`, signingSecret: key }), msg(), outbound);
      expect(result.status).toBe(200);
      const { headers, body } = got as unknown as { headers: Record<string, string>; body: string };
      expect(headers["content-type"]).toBe("application/json");
      expect(headers["x-rampart-event"]).toBe("finding.new");
      expect(headers["x-rampart-delivery"]).toBe("dlv-1");
      const sig = headers["x-rampart-signature"] ?? "";
      const [, t, v1] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(sig) ?? [];
      expect(t).toBe("1796126400");
      expect(v1).toBe(createHmac("sha256", key).update(`${t}.${body}`).digest("hex"));
      expect(JSON.parse(body)).toEqual({ schema: "rampart.notification/v1", kind: "event", id: "dlv-1", sentAt: "2026-12-01T12:00:00.000Z", events: [event()] });
    } finally {
      server.close();
    }
  });

  it("a 4xx other than 408/429 is permanent; 5xx, 408 and 429 are retried, with Retry-After", async () => {
    const webhook = ch("webhook", {}, { url: "https://hooks.example/x", signingSecret: "s".repeat(16) });
    await expect(send(webhook, msg(), capture({ status: 404, headers: {}, body: "no such hook" }).outbound)).rejects.toMatchObject({ retryable: false, status: 404, message: "HTTP 404: no such hook" });
    await expect(send(webhook, msg(), capture({ status: 503, headers: {}, body: "" }).outbound)).rejects.toMatchObject({ retryable: true, status: 503 });
    await expect(send(webhook, msg(), capture({ status: 429, headers: { "retry-after": "120" }, body: "" }).outbound)).rejects.toMatchObject({ retryable: true, retryAfterMs: 120_000 });
  });
});

describe("channel formats", () => {
  it("Slack: Block Kit with the severity label, escaped text and a link", async () => {
    const c = capture();
    await send(ch("slack", {}, { webhookUrl: "https://hooks.slack.com/services/T0/B0/xyz" }), msg([event({ lines: ["<!channel> & co"] })]), c.outbound);
    expect(c.requests[0]?.url).toBe("https://hooks.slack.com/services/T0/B0/xyz");
    const body = c.body();
    expect(body.text).toBe("[CRITICAL] 2 new critical findings on prod");
    expect(JSON.stringify(body.blocks)).toContain("&lt;!channel&gt; &amp; co");
    expect(JSON.stringify(body.blocks)).toContain("<https://rampart.example/env/env-1/posture?severity=critical&status=open|Open in Rampart>");
  });

  it("Discord: embeds with severity colour and label, and no mentions ever", async () => {
    const c = capture({ status: 204, headers: {}, body: "" });
    await send(ch("discord", {}, { webhookUrl: "https://discord.com/api/webhooks/1/abc" }), msg([event({ title: "@everyone look" })]), c.outbound);
    const body = c.body();
    expect(body.allowed_mentions).toEqual({ parse: [] });
    expect(body.embeds[0]).toMatchObject({ title: "[CRITICAL] @everyone look", color: 0xf2777a, url: event().link, footer: { text: "critical · prod" } });
  });

  it("ntfy: JSON publish to the server root with topic, priority, click and bearer token", async () => {
    const c = capture();
    await send(ch("ntfy", { serverUrl: "https://ntfy.example.com/" }, { topic: "rampart-alerts", token: "tk_secret_value" }), msg([event({ severity: "high" })]), c.outbound);
    expect(c.requests[0]).toMatchObject({ url: "https://ntfy.example.com/", headers: { authorization: "Bearer tk_secret_value" }, sensitiveHeaders: ["authorization"] });
    expect(c.body()).toMatchObject({ topic: "rampart-alerts", priority: 4, tags: ["rampart", "high"], click: event().link, title: "[HIGH] 2 new critical findings on prod" });
  });

  it("Gotify: /message with the app token header and a click URL", async () => {
    const c = capture();
    await send(ch("gotify", { serverUrl: "https://gotify.example.com/base" }, { token: "AbCdEf.123" }), msg(), c.outbound);
    expect(c.requests[0]).toMatchObject({ url: "https://gotify.example.com/base/message", headers: { "x-gotify-key": "AbCdEf.123" } });
    expect(c.body()).toMatchObject({ priority: 10, extras: { "client::notification": { click: { url: event().link } } } });
  });

  it("Telegram: sendMessage with escaped HTML; ok:false is a failure", async () => {
    const c = capture({ status: 200, headers: {}, body: '{"ok":true}' });
    const tg = ch("telegram", { chatId: "-100123" }, { botToken: "123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef123" });
    await send(tg, msg([event({ lines: ["a <b> & c"] })]), c.outbound);
    expect(c.requests[0]?.url).toBe("https://api.telegram.org/bot123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef123/sendMessage");
    expect(c.body()).toMatchObject({ chat_id: "-100123", parse_mode: "HTML" });
    expect(c.body().text).toContain("a &lt;b&gt; &amp; c");
    const bad = capture({ status: 400, headers: {}, body: '{"ok":false,"description":"Bad Request: chat not found"}' });
    await expect(send(tg, msg(), bad.outbound)).rejects.toMatchObject({ message: "HTTP 400: Bad Request: chat not found", retryable: false });
    // A long digest stays under Telegram's limit and closes every tag.
    const long = telegramText(msg(Array.from({ length: 60 }, (_, i) => event({ id: `e${i}`, summary: "x".repeat(200) })), "digest"));
    expect(long.length).toBeLessThan(4096);
    expect((long.match(/<b>/g) ?? []).length).toBe((long.match(/<\/b>/g) ?? []).length);
  });

  it("email: subject, text and escaped HTML through the mail transport", async () => {
    const c = capture();
    await send(ch("email", { host: "smtp.example.com", port: 587, security: "starttls", username: "u", from: "rampart@example.com", to: ["ops@example.com"] }, { password: "p4ss" }), msg([event({ title: "<x>" })]), c.outbound);
    expect(c.mails[0]).toMatchObject({ host: "smtp.example.com", port: 587, security: "starttls", username: "u", password: "p4ss", to: ["ops@example.com"], subject: "[CRITICAL] <x>" });
    expect(c.mails[0]?.html).toContain("Open in Rampart");
    expect(c.mails[0]?.text).toContain("RP-C001 on shop/web");
  });

  it("a digest lists every event under one headline", async () => {
    const c = capture();
    await send(ch("webhook", {}, { url: "https://hooks.example/x", signingSecret: "s".repeat(16) }), msg([event(), event({ id: "e2", severity: "low", title: "x" })], "digest"), c.outbound);
    expect(c.requests[0]?.headers?.["x-rampart-event"]).toBe("digest");
    expect(c.body()).toMatchObject({ kind: "digest", events: [{ id: "evt-1" }, { id: "e2" }] });
  });
});

describe("SMTP through the guard", () => {
  let smtp: NetServer | null = null;
  afterEach(() => {
    smtp?.close();
    smtp = null;
  });

  /** Just enough SMTP to accept one message. */
  async function fakeSmtp() {
    const received: string[] = [];
    smtp = createServer((socket) => {
      let data = false;
      let buf = "";
      socket.write("220 fake ESMTP\r\n");
      socket.on("data", (chunk) => {
        buf += chunk.toString();
        let i: number;
        while ((i = data ? buf.indexOf("\r\n.\r\n") : buf.indexOf("\r\n")) !== -1) {
          if (data) {
            received.push(buf.slice(0, i));
            buf = buf.slice(i + 5);
            data = false;
            socket.write("250 queued\r\n");
            continue;
          }
          const line = buf.slice(0, i);
          buf = buf.slice(i + 2);
          if (/^(EHLO|HELO)/i.test(line)) socket.write("250-fake\r\n250 8BITMIME\r\n");
          else if (/^DATA/i.test(line)) {
            data = true;
            socket.write("354 go\r\n");
          } else if (/^QUIT/i.test(line)) socket.end("221 bye\r\n");
          else socket.write("250 ok\r\n");
        }
      });
    });
    smtp.listen(0, "127.0.0.1");
    await once(smtp, "listening");
    return { port: (smtp.address() as AddressInfo).port, received };
  }

  it("delivers to an allowed host", async () => {
    const { port, received } = await fakeSmtp();
    const guard = new OutboundGuard({ allowlist: () => [], protectedTargets: () => [], testAllow: (a, p) => a === "127.0.0.1" && p === port });
    await guardedSendMail(guard, { host: "127.0.0.1", port, security: "none", from: "rampart@example.com", to: ["ops@example.com"], subject: "Hello", text: "body", html: "<p>body</p>" });
    expect(received[0]).toContain("Subject: Hello");
  });

  it("is blocked like HTTP, and plain SMTP is refused to hosts that aren't allowlisted", async () => {
    const guard = new OutboundGuard({
      allowlist: () => [],
      protectedTargets: () => [],
      resolve: async (h) => (h === "smtp.example.com" ? [{ address: "93.184.215.14", family: 4 }] : [{ address: "127.0.0.1", family: 4 }]),
    });
    const base = { port: 25, from: "a@example.com", to: ["b@example.com"], subject: "s", text: "t", html: "h" };
    await expect(guardedSendMail(guard, { ...base, host: "localhost", security: "starttls" })).rejects.toThrow(/loopback/);
    await expect(guardedSendMail(guard, { ...base, host: "evil.example", security: "starttls" })).rejects.toThrow(/loopback address/);
    await expect(guardedSendMail(guard, { ...base, host: "smtp.example.com", security: "none" })).rejects.toThrow(/Plain SMTP/);
  });
});
