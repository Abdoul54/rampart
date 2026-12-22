// Notifications: Settings → Notifications from the sidebar, the BETTER_AUTH_URL notice,
// allowing a private host, a webhook channel (generated signing secret shown once),
// Send test to a receiver on this machine's LAN address that checks the signature,
// the delivery log, secrets shown only by their last 4 characters after a reload, a
// channel to the cloud metadata address refused by the SSRF guard, ⌘K, audit rows,
// and deleting a channel with the typed-name confirmation. Needs a fresh stack (--token).
import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { networkInterfaces } from "node:os";
import { bodyText, palette, until } from "../lib.mjs";

/** This machine's first private IPv4 (the API runs here too, so it can reach it). */
function lanAddress() {
  for (const list of Object.values(networkInterfaces())) {
    for (const i of list ?? []) {
      if (i.family !== "IPv4" || i.internal) continue;
      if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(i.address)) return i.address;
    }
  }
  return null;
}

/** A webhook receiver: records requests, answers 200. */
function receiver(host) {
  const requests = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      requests.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
      res.writeHead(200, { "content-type": "text/plain" }).end("ok");
    });
  });
  return new Promise((resolve) => server.listen(0, host, () => resolve({ server, requests, port: server.address().port })));
}

/** Stripe-style check: X-Rampart-Signature: t=<unix>,v1=<hex hmac(secret, "t.body")>. */
function verifySignature(header, body, secret) {
  const parts = Object.fromEntries(String(header ?? "").split(",").map((p) => p.split("=")));
  if (!parts.t || !parts.v1) return false;
  const expected = createHmac("sha256", secret).update(`${parts.t}.${body}`).digest();
  const got = Buffer.from(parts.v1, "hex");
  return got.length === expected.length && timingSafeEqual(got, expected) && Math.abs(Date.now() / 1000 - Number(parts.t)) < 300;
}

/** @param {import("../lib.mjs").Run} run */
export default async function notifications(run) {
  const lan = lanAddress();
  run.must(lan, `this machine has a private IPv4 address (${lan})`);
  const rx = await receiver(lan);
  const hookUrl = `http://${lan}:${rx.port}/rampart-hook`;
  try {
    const page = await run.setupAdmin();
    const { base } = run;
    const api = (method, path, body) => run.api(page, method, path, body);
    const visible = async (locator, what, timeout = 10_000) =>
      run.check(await locator.first().waitFor({ timeout }).then(() => true, () => false), what);

    // Settings → Notifications ---------------------------------------------------------
    await page.getByRole("link", { name: "Notifications" }).click();
    await page.waitForURL(/\/settings\/notifications$/);
    await visible(page.getByText("No channels yet"), "empty state");
    await visible(page.getByText(/BETTER_AUTH_URL/), "the notice says links need BETTER_AUTH_URL (unset in the e2e stack)");
    await run.shot(page, "01-empty");

    // Allow the receiver's private address.
    await page.getByLabel("Private host, IP or range").fill(lan);
    await page.getByRole("button", { name: "Allow", exact: true }).click();
    await visible(page.getByRole("list", { name: "Allowed private hosts" }).getByText(lan, { exact: true }), `${lan} allowed`);
    await page.getByLabel("Private host, IP or range").fill("127.0.0.1");
    await page.getByRole("button", { name: "Allow", exact: true }).click();
    await visible(page.getByText(/loopback/i).last(), "loopback can't be allowed");
    await page.getByLabel("Private host, IP or range").fill("");

    // A webhook channel, signing secret generated and shown once -------------------------
    await page.getByRole("button", { name: "Add channel" }).first().click();
    await page.getByRole("menuitem", { name: "Webhook" }).click();
    await page.waitForURL(/\/settings\/notifications\/new\?type=webhook$/);
    await page.getByLabel("Name").fill("Ops webhook");
    await page.getByLabel("URL", { exact: true }).fill(hookUrl);
    await run.shot(page, "02-new-webhook");
    await page.getByRole("button", { name: "Create channel" }).click();
    const reveal = page.getByRole("dialog", { name: "Signing secret" });
    run.must(await reveal.waitFor({ timeout: 10_000 }).then(() => true, () => false), "the generated signing secret is shown once");
    const secret = await reveal.getByRole("textbox", { name: "Signing secret" }).inputValue();
    run.check(/^whsec_/.test(secret), "signing secret looks like whsec_…");
    await run.shot(page, "03-reveal");
    await reveal.getByRole("button", { name: "Done" }).click();
    await page.waitForURL(/\/settings\/notifications\/(?!new)[^/?]+$/);
    const channelId = page.url().split("/").pop();

    // Send test: 200, signed --------------------------------------------------------------
    await page.getByRole("button", { name: "Send test" }).click();
    await visible(page.getByText("Test sent"), "Send test reports success");
    run.check(await until(async () => rx.requests.length > 0, 10_000), "the receiver got the test");
    const req = rx.requests[0];
    run.check(req?.method === "POST" && req.url === "/rampart-hook", "POST to the configured path");
    run.check(verifySignature(req?.headers["x-rampart-signature"], req?.body ?? "", secret), "X-Rampart-Signature verifies with the signing secret");
    run.check(!verifySignature(req?.headers["x-rampart-signature"], `${req?.body ?? ""} `, secret), "a changed body doesn't verify");
    const payload = JSON.parse(req?.body ?? "{}");
    run.check(payload.schema === "rampart.notification/v1" && payload.kind === "test", "body: rampart.notification/v1, kind test");
    run.check(req?.headers["x-rampart-event"] && req?.headers["x-rampart-delivery"], "X-Rampart-Event and X-Rampart-Delivery headers");
    const log = page.getByRole("grid", { name: "Delivery log" });
    await visible(log.getByText("Sent", { exact: true }), "delivery log: Sent");
    await visible(log.getByText("200", { exact: true }), "delivery log: response 200");
    await run.shot(page, "04-test-sent");

    // Secrets are write-only ------------------------------------------------------------
    await page.reload();
    await page.waitForLoadState("networkidle");
    await visible(page.getByText(`•••• ${hookUrl.slice(-4)}`), "the URL shows only its last 4 characters");
    await visible(page.getByText(`•••• ${secret.slice(-4)}`), "the signing secret shows only its last 4 characters");
    const text = await bodyText(page);
    run.check(!text.includes(hookUrl) && !text.includes(secret), "the page doesn't contain the URL or the secret");
    const view = await api("GET", `/notifications/channels/${channelId}`);
    const raw = JSON.stringify(view.body);
    run.check(view.status === 200 && !raw.includes(hookUrl) && !raw.includes(secret), "the API doesn't return them either");
    await run.shot(page, "05-write-only");

    // A channel to the cloud metadata address is refused ---------------------------------------
    const metadata = await api("POST", "/notifications/channels", {
      type: "webhook",
      name: "Metadata",
      secrets: { url: "http://169.254.169.254/latest/meta-data/" },
    });
    run.must(metadata.status === 201, "a channel to 169.254.169.254 can be saved (the guard checks at send time)");
    await page.goto(`${base}/settings/notifications/${metadata.body.channel.id}`);
    await page.getByRole("button", { name: "Send test" }).click();
    await visible(page.getByText("Test failed"), "Send test to 169.254.169.254 fails");
    const metaLog = page.getByRole("grid", { name: "Delivery log" });
    await visible(metaLog.getByText(/Blocked: .*169\.254\.169\.254/), "the log says it was blocked, and why");
    run.check(rx.requests.length === 1, "nothing else reached the receiver");
    await run.shot(page, "06-metadata-blocked");

    // ⌘K -------------------------------------------------------------------------------
    await page.goto(`${base}/`);
    await palette(page, "Notifications");
    await visible(page.getByRole("option", { name: "Notifications", exact: true }), "⌘K lists Notifications");
    await page.keyboard.press("Enter");
    await page.waitForURL(/\/settings\/notifications$/);
    run.check(true, "⌘K opens Settings → Notifications");
    await visible(page.getByRole("link", { name: "Ops webhook" }), "the list shows the channel");
    await run.shot(page, "07-list");

    // Audit -------------------------------------------------------------------------------
    const audit = (await api("GET", "/audit?action=notifications.&limit=50")).body?.entries ?? [];
    const actions = new Set(audit.map((e) => e.action));
    for (const a of ["notifications.settings_update", "notifications.channel_create", "notifications.channel_test"]) run.check(actions.has(a), `audit has ${a}`);
    run.check(!JSON.stringify(audit).includes(secret) && !JSON.stringify(audit).includes(hookUrl), "audit rows carry no secrets");

    // Delete with the typed name ------------------------------------------------------------
    await page.getByRole("button", { name: "Actions for Metadata" }).click();
    await page.getByRole("menuitem", { name: "Delete…" }).click();
    const confirm = page.getByRole("alertdialog").or(page.getByRole("dialog"));
    const action = confirm.getByRole("button", { name: "Delete channel" });
    run.check(await action.isDisabled(), "Delete waits for the typed name");
    await confirm.getByRole("textbox").fill("Metadata");
    await action.click();
    await visible(page.getByText("Metadata deleted"), "channel deleted");
    run.check(await page.getByRole("link", { name: "Metadata" }).count().then((n) => n === 0), "it's gone from the list");
  } finally {
    rx.server.close();
  }
}
