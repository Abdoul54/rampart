// First run: open the printed setup link, create the admin, land signed in.
// Checks the token is prefilled and dropped from the address bar, the session
// cookie (Secure over HTTPS), the quick-try banner when --expect-banner is given,
// and that the setup page is closed once an admin exists.
//
// Against the dev stack: no options needed (it builds the link from --token).
// Against an image: --setup-url 'https://localhost:9443/setup#token=…' --expect-banner yes|no
import { ADMIN, bodyText } from "../lib.mjs";

const NOTE = "Quick-try mode: fine for testing. For real servers, use the compose install.";

/** @param {import("../lib.mjs").Run} run */
export default async function setup(run) {
  const url = run.opts.setupUrl ?? (run.opts.token ? `${run.base}/setup#token=${run.opts.token}` : null);
  run.must(url, "a setup link (--setup-url, or --token with --base-url)");
  const origin = new URL(url).origin;
  const token = new URL(url).hash.replace(/^#token=/, "");

  const page = await run.page("setup");
  await page.goto(url);
  run.must(await page.waitForURL(/\/setup$/, { timeout: 30_000 }).then(() => true, () => false), "the token is removed from the address bar");
  run.check((await page.locator("#token").inputValue()) === token, "the token is prefilled from the link");
  run.check(await page.getByText("Filled in from your setup link.").isVisible(), "the page says where the token came from");
  run.check((await page.evaluate(() => document.activeElement?.id)) === "name", "focus starts on the name field");
  await run.shot(page, "01-setup");

  await page.fill("#name", ADMIN.name);
  await page.fill("#email", ADMIN.email);
  await page.fill("#password", ADMIN.password);
  await page.fill("#confirm", ADMIN.password);
  await run.signInSlot();
  await page.getByRole("button", { name: "Create admin account" }).click();
  run.must(
    await page.waitForURL((u) => !u.pathname.startsWith("/setup") && !u.pathname.startsWith("/login"), { timeout: 30_000 }).then(() => true, () => false),
    "the admin is created and signed in",
  );

  const cookies = await page.context().cookies();
  const session = cookies.find((c) => c.name.endsWith("rampart.session_token"));
  run.check(session?.httpOnly, `session cookie set, HttpOnly (${session?.name})`);
  if (origin.startsWith("https:")) run.check(session?.secure && session.name.startsWith("__Secure-"), "over HTTPS the session cookie is Secure (__Secure- prefix)");

  const banner = page.getByText(NOTE);
  const shown = await banner.waitFor({ timeout: 10_000 }).then(() => true, () => false);
  if (run.opts.expectBanner) {
    run.check((run.opts.expectBanner === "yes") === shown, `quick-try banner ${shown ? "shown" : "not shown"} (expected ${run.opts.expectBanner})`);
    if (shown) {
      const href = await page.getByRole("link", { name: "Compose install" }).getAttribute("href");
      run.check(href?.includes("#install-with-docker-compose-recommended"), "the banner links to the compose install");
    }
  }
  await page.waitForLoadState("networkidle");
  await run.shot(page, "02-dashboard");

  // The setup token is single use: with an admin in place, /setup sends you on.
  const again = await run.page("setup-again");
  await again.goto(`${origin}/setup`);
  await again.waitForLoadState("networkidle");
  run.check(!new URL(again.url()).pathname.startsWith("/setup"), `/setup is closed once an admin exists (→ ${new URL(again.url()).pathname})`);
  run.check(!/Something went wrong/.test(await bodyText(page)), "no error screen");
}
