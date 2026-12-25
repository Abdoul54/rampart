# Changelog

All notable changes to Rampart. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/) (0.x: minor releases may break things). Each GitHub Release also lists every commit, grouped by conventional-commit type.

## Unreleased

## 0.8.1 (2026-12-25)

A problem in an image is one finding, an agent's scans wait for the agent, and a scan always has its own image's name.

### Upgrading from 0.8.0

- With the `0.8` tag, `docker compose pull && docker compose up -d`. Update the agents the same way; 0.8.0 agents keep working.
- Two migrations run on first start. One only adds columns: findings keep their status, reasons, dates and history, and nothing is recorded as fixed or notified. The other clears scan names that older versions may have got wrong (see Fixed).
- **The number of open findings can go down**: a problem in an image now counts once, not once per service. The score doesn't change.
- **Acceptances of a secret in an image** cover the secrets the finding showed at the upgrade. A later image with another one opens the finding again.

### Changed

- **A secret or a vulnerability in an image is one finding**, not one per container: a row with the image's name and who uses it ("5 services"), on Posture, the overview, the header, ⌘K and in notifications. Open it for the services and containers, each with its own status and history, and accept the risk for one of them or for all. A service that starts using the image later shows as open.
- **Accepting a secret in an image covers the secrets found at that time**, by file path and rule, never by value. If a later image has a new or a different one, the finding opens again, and a block policy stops that deploy again.
- **Scans of images on an agent's host wait for the agent** instead of failing when it isn't connected, for example just after Rampart restarts. There is no time limit, other hosts' scans go on, and a connection lost while the image is read puts the scan back up to three times. The Vulnerabilities page lists what is waiting, with a button to cancel it. Revoking the agent or deleting the environment drops its waiting scans.
- Node 26.15.1 in the images.

### Fixed

- An image on an agent's host that was being scanned when Rampart stopped was marked as failed. Its scan goes back to the queue now, like any other.
- **Scans could carry another image's name, in every version since 0.1.0.** When several images arrived on a host within a few seconds (`docker compose pull`, for example), the scans that this started were all named after the first one pulled.
  - **Only the name was wrong.** Each image was scanned by its own id, so its vulnerabilities, secrets, findings and counts are its own. Accepted CVEs go by the image's own repositories, not by this name, so an acceptance never hid a CVE in another image.
  - **Where it showed:** the scan queue and the Activity pill while the scan was waiting or running, Rampart's log, and since 0.4.0 the notifications about fixable critical CVEs and secrets in an image. If you got one of those, open its link: it leads to the right image, even where the message names another.
  - **The upgrade corrects the saved names** the first time Rampart reaches each host, from the image's own tags, without scanning again. A scan of an image that is no longer there loses its name. Notifications already created and audit entries stay as they were written, so a "Scan now" entry can still have the wrong name next to the right image id.

### Security

- The known Go vulnerabilities in the bundled Trivy and docker compose are still there: neither project had a release with the fixes when this one was made. They are listed, each with its reason, in [scripts/dogfood-allow.json](scripts/dogfood-allow.json), and accepted until 26 January 2027 at the latest.

## 0.8.0 (2026-12-24)

Act on several rows at once, two-factor authentication as a choice, and pages that keep up on their own.

### Upgrading from 0.7

- **An install on `0.7` or older doesn't get 0.8.0, or its security fix, on its own.** Those tags never move to 0.8, so pulling them again changes nothing, and they get no more releases or weekly rebuilds. [Back up](README.md#backup-and-restore), then switch all three images (`rampart`, `rampart-socket-proxy` and `rampart-agent`) to `0.8`:

  ```sh
  # Rampart and its socket proxy: in the folder with compose.yml
  sed -i.bak -E 's/(rampart(-socket-proxy)?):0\.[2-7](\.[0-9]+(-r[0-9]+)?)?/\1:0.8/' compose.yml
  docker compose pull && docker compose up -d

  # The agent: on each agent host, in the folder with compose.agent.yml
  sed -i.bak -E 's/(rampart-agent):0\.7(\.[0-9]+(-r[0-9]+)?)?/\1:0.8/' compose.agent.yml
  docker compose -f compose.agent.yml pull && docker compose -f compose.agent.yml up -d
  ```

  - If you set `RAMPART_IMAGE`, `RAMPART_PROXY_IMAGE` or `RAMPART_AGENT_IMAGE` (for the GHCR mirror, say), change the tag there instead.
  - Started with `docker run`: pull `lo119/rampart:0.8` (`lo119/rampart-agent:0.8` for the agent), remove the old container, and run the same command with the new tag. The volume keeps the data, and the agent stays enrolled.
  - Nothing else in `compose.yml` has changed since 0.2, so the commands work from any of those versions; read the notes of the versions in between too. From 0.1, follow [the README](README.md#update): that one needs the new `compose.yml`.
- A migration runs on first start: it adds a table for the notes users can dismiss, and carries the two-factor setting over.
- **Two-factor authentication stays required for admins if it was.** Until now that was the default, and requiring it is now a choice. The migration saves "Admins only" on every install that hadn't turned it off, so an upgrade never loosens it. Global admins see a note about it once.
- The setting `security.require_2fa_admins` (`true` / `false`) in `/api/settings` is now `security.require_2fa` (`off` / `admins` / `everyone`). The old name still works for updates in 0.8, see Deprecated below; reading the settings returns only the new one.

### Added

- **Require 2FA** on the Users page has three choices: **Off**, **Admins only** and **Everyone**. Whoever it applies to gets 72 hours to set it up, as before, and switching from Admins only to Everyone doesn't restart the time admins already have. Every change is in the audit log with the values before and after.
- **Select several rows and act on them at once** in the lists of containers (start, stop, restart, remove), images, volumes and networks (remove), posture findings (accept the risk, with one reason and expiry) and users (disable). Checkboxes, `Shift` for a range, `x`, ⌘A / Ctrl+A and `Esc`; on a phone, a select mode. Docker actions run in the background, four at a time, with progress in the Activity pill and a result for every item. Removing and disabling list every name and take a typed word. Rampart's own containers and an environment's own agent are always left alone. Each item has its own row in the audit log, next to one for the request and one for the summary. See "Acting on several items at once" in the README.
- "Turn on two-factor" on the getting-started checklist, and a note on the account page. Each user can dismiss them separately. Once dismissed, or once 2FA is on, they don't come back, on any device.
- **Live updates:** when containers change in an environment (started, stopped, created or removed, through Rampart or not), or a deploy, a pull or a bulk action starts or ends, open pages hear about it at once and refetch. The overview's container counts come from the live container list, not the last health check, so they never say "0 running" just after containers started. The message only says what changed, never the data, and goes only to users who can read that environment.
- On a phone, lists show what tells their rows apart and nothing more: status, name and one key value (state and CPU for containers, severity and subject for findings, actor, action and outcome for the audit log, and so on). Tapping a row opens its page or panel, which has the rest, so nothing needs a sideways swipe.
- `b` jumps to the actions for the selected rows, `Esc` goes back to the list, and screen readers hear how many rows are selected.
- Editors ask before unsaved work is lost: a new or edited compose file, a policy, a notification channel. Closing the tab, following a link and ⌘K all ask.
- The names in the lists are links: Ctrl+click, ⌘-click or the middle button open them in a new tab.
- Addresses that lead nowhere (a removed container, a mistyped link) get a page of Rampart's own, which says what is missing and links to the list it was in.
- Every internal error (a 500) is in Rampart's log, in one form: the route, a request id and the stack. The id is also sent with every response as `X-Request-Id`, so an error seen in the browser can be found with `docker compose logs rampart | grep <id>`. Entries never have the address's ids or query, headers, bodies, or an error message that could quote them.

### Changed

- **New installs no longer require 2FA for admins:** no banner, and nobody is blocked for not having it.
- In the lists, violet now marks selected rows. The row the keyboard is on (`j`/`k`) has a neutral outline instead.
- The users list has sortable columns, and `j`/`k` and `Enter` like the other lists.
- Detail pages: the tab strip stays at the top while the page scrolls, and on a narrow screen it scrolls sideways instead of running off the edge. Names of environment variables, labels and options are monospace.
- Loading inside detail pages, panels and dialogs shows the shape of what's coming instead of a spinner. The placeholders now also show on panels and dialogs, where they were the same colour as the background.
- On a phone, the finding, CVE and audit entry panels take the whole screen, and an unhealthy or starting container shows its health in place of its state so it fits its column.
- **Kill** asks first and says what is lost. It sat right under Restart and acted on one click.
- While Rampart is unreachable, the actions that would change the host are off and say why, and one pressed anyway is answered in the "Reconnecting" strip instead of an error message.
- The getting-started checklist folds the steps already done into one line, and shows a user only the steps their role can finish.
- On a detail page, the header's counts say which environment they cover, so they no longer look like the item's own.
- Failures and warnings have their own colours, always with an icon and words. The severity colours now only ever mean the severity of a finding or a CVE. In container logs, stderr lines are marked `stderr` instead of being coloured.
- "Reset a password" shows the command for the Docker image first.
- While Rampart's UI starts or restarts, its pages answer 503 with `Retry-After` instead of an internal error.

### Fixed

- "Reconnecting to Rampart" appeared, and logs and terminals were refused, after opening about 30 pages in a minute. The connection each page keeps open now has its own budget, and a page whose connection is refused while Rampart answers no longer calls it an outage.
- Keyboard focus is clearly visible on rows, in ⌘K, in menus and on buttons. In the lists, `j`/`k` move the real focus, so screen readers follow, and closing a dialog or panel returns the focus to what opened it.
- On a phone, a user's page fits, and **Deploy** is no longer cut off in the compose editor.
- `Enter` on a focused button in a list page (a filter, a column header, **Prune…**) opened the row under the cursor instead of pressing the button.

### Security

- **A tab left open carried on after someone else logged in from the same browser** (low severity; every version up to and including 0.7.1). It takes two tabs on the login page: one person logs in on the first, and later someone else logs in on the second without the first person logging out. The first tab then still showed the first person's name and the data it had loaded, but its requests went out as the second person. So the second person could read what was on screen (for example the list of users, from an admin's tab), and anything done in that tab was done with the second person's permissions and recorded under their name in the audit log. Nobody gained access the browser wasn't already logged in with, and logging out first was always safe.

  Now a page says which user it was loaded for with every request and stream. The API refuses it when the session is someone else's, and records the refusal, and every other open tab reloads as soon as someone logs in. If you can't upgrade yet: log out before someone else uses the same browser, or give each person their own browser profile.

  The fix is only in 0.8.0 and later, and an install on `0.7` or older doesn't get it on its own: see "Upgrading from 0.7" above for how to switch.

- Node 26.15.0 fixes 14 CVEs in Node itself, 4 of them high (HTTP/2, TLS and cryptography). Image scanners don't list them, Rampart's own included, because the `node` program isn't installed as a package. The agent image has the same update.
- cosign 3.1.6, which checks Trivy's signature while the image is built, and hono 4.13.27. Their advisories don't affect a running Rampart.
- The release gate still accepts six CVEs in the Trivy 0.77.0 and docker compose 5.8.1 binaries, because neither project has released a build with the fixes yet. `scripts/dogfood-allow.json` lists each with its reason and its expiry, 2027-01-03 or 2027-01-05.

### Documentation

- The 0.6.0 notes left out the phone and tablet layout, which shipped in that release: on a phone the sidebar opens as a sheet from a button in the header, the page takes the whole width, the Activity pill sits at the bottom of the screen, and wide lists scroll inside their own box. On any touch screen, controls, rows and links are at least 44 px. The phone changes in this release build on it.

### Deprecated

- `security.require_2fa_admins` in `PATCH /api/settings`. In 0.8.x it still sets `security.require_2fa`: `true` raises `off` to `admins` and leaves `admins` and `everyone` as they are, so it never narrows the requirement; `false` means `off`. Each use writes a warning to the API log and is marked in the audit log. **0.9.0 removes it:** update scripts to send `security.require_2fa`.

## 0.7.1 (2026-12-22)

The images now have a `latest` tag.

### Upgrading from 0.7.0

- The `0.7` tag moves to 0.7.1: pull it again (`docker compose pull && docker compose up -d`, and the same on agent hosts). No migration, nothing to change in `compose.yml` or `compose.agent.yml`.

### Added

- **`latest` tag:** the three images (`lo119/rampart`, `lo119/rampart-socket-proxy` and `lo119/rampart-agent`, and the GHCR mirror) now have `latest`, so `docker pull lo119/rampart` works. It is the same image as the newest release's minor tag (now `0.7`), signed the same way, and follows its patches and weekly rebuilds. A patch to an older minor never takes it back. Keep deploying `0.7`, as `compose.yml` does: Rampart's own posture flags containers on `latest` (`RP-C013`), and `latest` moves on to the next minor, which can come with upgrade steps.

## 0.7.0 (2026-12-22)

Remote hosts: an agent connects another Docker host to Rampart by dialing out, so that host opens no port.

### Upgrading from 0.6

- **Tags `0.6` and `0.6.x` stay on 0.6.** Switch `0.6` to `0.7` in `compose.yml` (both images; nothing else in the file changed) or in your `docker run` command. A migration adds the agent tables on first start.
- On first start Rampart creates `/data/identity-key`, the key agents pin. The backup command now includes it: keep it with the database, or every agent must be enrolled again after a restore.
- The generated self-signed certificate now keeps its key when it renews, because agents pin that key. A certificate you provide works as before; when you replace it, Rampart sends connected agents the new pin.
- Nothing else changes if you don't add an agent. If you do, and Rampart sits behind a reverse proxy, the proxy must pass WebSockets through on `/ws/agent`.

### Added

- Agents: **Settings → Environments → Add → Agent** (or ⌘K, "Add an agent") makes a one-time enrollment token and shows an env file plus the Compose or `docker run` commands to start the agent on the other host, then follows along until it enrolls and connects. The agent (`lo119/rampart-agent`, a second image, signed and gated like the others) runs next to that host's Docker socket and dials out to Rampart over TLS. One WebSocket carries the Docker API, so containers, logs, the terminal, stacks, images, volumes, networks, posture, scans and the overview all work on that host as on the local one.
- Read-only agents (`RAMPART_AGENT_MODE=read-only`): Rampart can list, inspect, read logs and stats, and scan images, and nothing else. The agent enforces it with its own allow-list. Rampart disables what such an agent would refuse and says why ("This agent is read-only"), in menus as well as tooltips.
- Mutual trust without a CA: the agent pins Rampart's TLS key and identity key, Rampart pins the agent's key, and on every connection each side signs the other's challenge. With a publicly trusted certificate behind a reverse proxy, choose **System CAs** instead of a pin.
- Each agent's page shows its status, mode, version, host name, the address it connects from, its key fingerprint, and Rampart's current TLS pin with the repin command. From there you can re-enroll the agent with a new token, or revoke it (the environment's name, typed), which closes its tunnel at once.
- An agent's first connection and connections from an address it hasn't used before are audited (`agents.connected`). An unseen address also sends a notification (`agent.new_address`, high). Routine reconnects stay quiet.
- The agent logs every change it relays and every request it refuses on its own host, so the host's owner can audit Rampart independently. Bodies, queries and headers are never logged.
- `rotate-identity --yes` replaces Rampart's identity key if it may have leaked: it revokes every agent and voids unused enrollment tokens (audited).
- The agent's own container is marked in its environment's container list. Stopping, restarting or killing it from Rampart disconnects the environment, so Rampart asks first and says how to reconnect (`docker start rampart-agent` on that host). Removing it takes the environment's name.

### Changed

- Scans on an agent's host export the image over the tunnel: one export per agent at a time, behind local work unless you start the scan or pulled the image through Rampart, and only images up to `SCAN_AGENT_MAX_MB` (default 2048).
- Posture checks on an agent's host send at most 8 Docker requests at a time (50 a second), so a host with hundreds of containers stays under the tunnel's limits.
- Stacks: a relative bind source (`./data:/data`) is refused on an agent's host, because it would point inside Rampart's container (use a named volume or an absolute path on that host). On the local host it's now a warning, shown in the editor.

### Fixed

- Publishing no longer fails when Docker Hub is slow to show a tag that was just written. The 0.6.1 release stopped when the moved `0.6` tag still read as the old image about a second after the copy, although it was correct minutes later. The check after a push and the check after moving the minor tag now read the tag again for up to about 30 seconds before failing, with the same error as before. A tag that already existed is still read only once, and any other digest there is refused (tags stay immutable). Weekly rebuilds use the scripts from the latest release tag, so they have it from 0.7.0 on.
- With "reduce motion" turned on in your system settings, the Activity island only fades in and out: it no longer grows, slides or rolls its text.

### Security

- The image's docker CLI moves to 29.10.2 (built with Go 1.27.5, with compose v5.8.1) and its Trivy to 0.77.0 (its checksums verified against Trivy's signed release). That fixes CVE-2026-116591 (high, `klauspost/compress`) in compose and Trivy, and the recent Go CVEs in the docker CLI itself. Five of those Go CVEs (CVE-2026-97044, -97048, -97049, -97050, -97053, high, in Go's standard library and `golang.org/x/net`) remain in compose and Trivy: neither upstream has a release built with the fixed Go yet. The release gate accepts exactly those rows until 2027-01-05, and a patch release moves the pins once fixed releases are old enough.
- Two new unauthenticated endpoints face the network: `POST /api/agents/enroll` (a one-time token, single use, an hour, rate limited per address, failures audited) and `/ws/agent` (no request reaches a host before both sides have signed the other's challenge). [SECURITY.md](SECURITY.md#the-agents-threat-model) has the agent's threat model, and what a full-mode agent gives Rampart.
||||||| c5ee64f

## 0.6.1 (2026-12-13)

Additional environments on this host reach their own Docker socket again.

### Upgrading from 0.6.0

- The `0.6` tag moves to 0.6.1: pull it again (`docker compose pull && docker compose up -d`). No migration, nothing to change in `compose.yml`.

### Fixed

- In the compose install, additional unix:// environments could be routed to the socket proxy's Docker instead of their own socket. If you added such environments, check recent actions in the audit log. Rampart's Docker client took its defaults from `DOCKER_HOST` (the socket proxy, in `compose.yml`) and only set the socket path itself, so the proxy's address won; every field that chooses where a request goes is now set per environment. The `local` environment, `tcp://` environments and the quick-try `docker run` were not affected.
- On a short window, the sidebar's links no longer run off the bottom: the list of pages scrolls on its own, with the logo, search and environment switcher above it and your account menu below.

## 0.6.0 (2026-12-13)

The Line on every page, chrome in glass, and a first run that fits on one screen.

### Upgrading from 0.5

- **Tags `0.5` and `0.5.x` stay on 0.5.** Switch `0.5` to `0.6` in `compose.yml` (both images; nothing else in the file changed) or in your `docker run` command. Nothing else to do: there is no migration this time.

### Added

- The Line: every page header shows the open findings, with their counts after the title and a thin line along its bottom edge. The line's length is the distance to a perfect score, split by severity, so fixing a finding shortens its segment. On pages outside an environment (audit, settings) the counts are summed over every environment you can read, and the line and score are the worst environment's, named ("worst: prod-vps"). It updates without a reload. On narrow screens the line is hidden and a labelled chip shows the criticals, when there are any.
- Reconnecting: when the API can't be reached (a restart, a crash, the network), a calm "Reconnecting to Rampart…" strip appears at the top of the page. Requests pause instead of failing, so there are no error toasts or failed requests piling up, a link clicked meanwhile opens once Rampart is back, and the strip goes away on its own. A small presence WebSocket (`/ws/presence`, one per tab, signed-in users only) tells the page at once when the API goes away.
- Score dial: the overview shows the score as a half-ring next to the grade. It sweeps in when the page opens, and summary numbers (the score, the counts in the header, the summary strip, the fleet summary) roll to their new value when they change.
- The fleet view's rows show each environment's line next to its open findings.
- Liquid glass: the sidebar, menus, dialogs, sheets, toasts and the activity island float as glass over a dim violet light, and the main panel is a near-opaque slab, so lists, logs, editors and the terminal read exactly as before. Everything turns solid with "reduce transparency" or "increase contrast" turned on in your system settings.
- Containers and stacks say what they're doing while an action runs ("Stopping…", "Restarting…", "Deploying…", "Pulling images…"), and then show the new state straight away, without flashing back to the old one.
- Password fields have a show/hide button and warn when Caps Lock is on. When you choose a password (setup, invite, reset), "At least 12 characters" and "Passwords match" tick as you type.

### Changed

- The posture trend draws in from left to right. On an environment's first day it says when the trend starts instead of drawing an empty 30-day chart, and a day with no snapshot on either side shows as a visible dot.
- "What changed since yesterday" no longer lists every finding and container as new on an environment's first day: it says once that everything is new.
- The activity pill uses a shorter label for the vulnerability database ("Downloading CVE database"), so it isn't cut off. The panel keeps the full wording.
- The overview's connection check and the fleet summary load as skeletons instead of spinners.
- Lists (containers, stacks, images, volumes, networks, posture, vulnerabilities, audit, fleet): rows enter one after another the first time a list shows its data, and never again: a refetch, a sort, a filter or a new row just appears. Filtering the posture keeps the findings on screen until the new ones arrive, instead of flashing a skeleton.
- A restarting (or removing) container's status dot pulses; every other dot is still. No pulse with `prefers-reduced-motion`.
- The summary strips above the lists roll their numbers when they change (counts, sizes, the posture score, critical CVEs, scan progress). Numbers inside rows never move. The posture and vulnerability strips load as skeletons instead of spinners.
- New fonts: Onest for the interface and Martian Mono (slightly condensed) for container names, images, digests, ports and the terminal. Both are bundled, so nothing is fetched from the internet.
- The login, setup, invite and reset pages are centred, and from tablet width up the pane splits into the brand on one side and the form on the other. The setup form fits a 1280×720 screen without scrolling. When the setup link filled in the token, it shows as one line with a "Change" button. After a wrong password, the email stays and the password is selected so you can retype it.
- Copy buttons all work the same way: the icon turns into a check, screen readers hear "Copied", and on a plain-HTTP page (where browsers block copying) you get a message instead of nothing.

### Fixed

- Turning two-factor authentication on or off no longer sends you to the login page and back to the overview within half a minute. Better Auth swaps the session for a new one when 2FA changes, and the page's presence socket (unreleased, from this cycle) took the old session's end for a sign-out. It now asks whether the session was replaced and reconnects if so.

### Security

- The last Dependabot alert (minimatch 11.0.9, low, in lint and build tooling only) is fixed with minimatch 11.0.10. None of those packages ships in the image.
- CVE-2026-116591 (high, `klauspost/compress`) is in two programs the image ships: Trivy 0.76.2 and the docker compose plugin 5.8.0. Both upstreams have released a fix (Trivy 0.77.0, compose 5.8.1 in the docker 29.10.2 CLI image), but neither is old enough yet for the release-age rules that guard the image's supply chain. The release gate accepts the CVE in exactly those two files until 2026-12-20 (compose) and 2026-12-22 (Trivy); a 0.6.1 patch release with both updates follows before then.

## 0.5.0 (2026-12-06)

The interface moves, explains itself and keeps what went wrong.

### Upgrading from 0.4

- **Tags `0.4` and `0.4.x` stay on 0.4.** Switch `0.4` to `0.5` in `compose.yml` (both images; nothing else in the file changed) or in your `docker run` command. Nothing else to do: a migration adds the `stack_job_logs` table on first start.

### Added

- Motion foundation: one set of curves and durations (120/180/240 ms). Popovers and menus grow from their trigger, dialogs settle in centred, sheets enter and leave by the same edge, and tabs have one indicator that slides between them. Buttons give press feedback. ⌘K and keyboard shortcuts open with no animation. With `prefers-reduced-motion`, fades stay and movement goes. With `prefers-reduced-transparency` or `prefers-contrast: more`, translucent surfaces turn solid.
- Shell: the sidebar's active item slides to the link you click. Pages fade in on navigation, and a navigation that takes longer than 150 ms shows the next page's title and a skeleton. List column headers stay readable while rows scroll under them.
- Activity island: pulls, stack operations, the scan queue and the vulnerability database download show as a pill at the bottom of the sidebar. It changes shape with what is happening, briefly holds the outcome, and opens into a panel with live output. Escape folds it back, and results are announced to screen readers.
- Kept job output: each stack keeps the output of its last 10 operations (deploy, redeploy, pull, stop, start, down), up to 256 KiB each (the end is kept), scrubbed of the stack's `.env` secrets. The output is saved every few seconds while the operation runs, so a crash or a kill keeps it up to then, marked interrupted. The stack page shows the last deploy with its exit code, time and a View log link. The Output tab lists recent operations, and audit rows link to the operation's output. Readable by those who can run stack operations (`stacks:operate`), through `GET /api/environments/:envId/stacks/:stackId/jobs` and `/jobs/:jobId`.
- Empty states: every list says what it holds and offers the one action that fills it. When filters hide everything, the action clears them instead.
- Loading says what is loading: skeletons in the shape of the content instead of spinners. The vulnerability database download says how big it is and roughly how long it takes. The first-run checklist's scan step says what it is waiting for.
- Findings in plain words: every rule has a one-sentence summary ("What it means"), and its description and fix are written for someone who isn't a security specialist. The precise technical detail is a separate note.

### Changed

- Inter uses its optical-size axis, and letter spacing is set per text size.
- `stacks.job_finished` audit rows for operations cut short by a restart now give their duration up to the last saved output.

### Security

- Dependabot's 27 alerts on the repository (1 critical, 21 high) are all in lint and build tooling. None of those packages ships in the image, and the image's npm packages have no known vulnerabilities. Fixed: eslint 10.16.0, cross-spawn 7.1.2, tar 8.0.2 (build-time file tracing) and esbuild 0.25.12 (a loader drizzle-kit never runs), the last three through scoped pnpm overrides. One low (minimatch 11.0.9, dev only) stays open until its fix is 7 days old. [Dependency alerts vs image scan results](docs/security/dependency-alerts.md) explains what each report covers.

## 0.4.0 (2026-12-05)

Notifications: hear about what matters without watching the dashboard.

### Upgrading from 0.3

- **Tags `0.3` and `0.3.x` stay on 0.3.** Switch `0.3` to `0.4` in `compose.yml` (both images) or in your `docker run` command. On first start Rampart creates `/data/secret-key`, which encrypts notification credentials: back it up with the database (the backup command now includes it), or set `RAMPART_SECRET_KEY` (at least 32 characters) yourself. Set `BETTER_AUTH_URL` if you want messages to link back to Rampart.

### Added

- Notification channels: generic webhook (JSON signed with `X-Rampart-Signature`), Slack, Discord, ntfy, Gotify, Telegram and email (SMTP). Each picks its events, environments, a minimum severity (high by default, so a first channel isn't noisy) and an optional digest. Settings → Notifications, admins with a global grant (`notifications:manage`).
- Events: new critical or high finding, new fixable critical CVE, image secret found, deploy blocked by policy, break-glass override, policy weakened, audit chain verification failed, environment offline / back online, scanner DB update failing, new admin grant, 2FA reset, user disabled, repeated failed sign-ins or a 2FA lockout, and channel paused. Each carries a severity and a link to the right page.
- Delivery queue with retries and backoff, repeats sent once, digests (critical and account security events always go at once), a delivery log per channel, Send test, and channels paused after 5 failed deliveries in a row, with a strip on every page for admins until resumed.
- Channel credentials encrypted at rest (AES-256-GCM) and write-only: only their last 4 characters are ever shown. Messages never include env values or secrets.
- Outbound request guard (SSRF): only public addresses, checked after DNS and on every redirect (only 307/308, at most 3), with IPv4-in-IPv6 forms covered. Admins can open private hosts or ranges, never loopback, link-local or metadata. Docker endpoints (`DOCKER_HOST`, the socket proxy, every environment's endpoint) and Rampart's own addresses are always blocked.
- ⌘K: "Notifications", "Add notification channel".
- Every channel change, test send, resume and allowlist change is audited, plus `notifications.channel_pause` by Rampart.

### Changed

- The backup command also copies `secret-key`.
- The generic settings route no longer returns the private-hosts allowlist; it lives under `/api/notifications/settings`.

## 0.3.0 (2026-12-05)

Policies & Gates: decide what a deploy may ship.

### Upgrading from 0.2

- **Tags `0.2` and `0.2.x` stay on 0.2.** Switch `0.2` to `0.3` in `compose.yml` (both images; nothing else in the file changed) or in your `docker run` command. Nothing else to do: every environment starts on the built-in `baseline` policy (warn), so deploys behave as before. Switch an environment to `strict` (or your own policy) in **Settings → Policies**, after a dry run.

### Added

- Policies: the built-ins `baseline` (warn) and `strict` (block on critical and high, unscanned images warn), read-only. Admins can add custom policies with a mode, the severities that block, per-rule actions (`block`, `warn`, `off`) and what to do with images not scanned yet.
- A policy per environment, and optionally per stack. A policy weaker than the one it replaces needs a typed reason. For a stack, the reason is also recorded and shown on the stack, and it holds only while both policies stay unchanged.
- The deploy gate: in block mode, Deploy and Redeploy stop on blocking items (`409 policy_blocked`), and the dialog lists each one with how to fix it. Admins can accept the risk from the dialog, or override (break-glass) with a reason that names exactly the blocking items. The override is audited, recorded in an append-only table, and shown on the stack until a deploy passes the policy. Accepted findings never block.
- Dry run: what a policy would block right now (every managed stack as if deployed, and the running containers it would flag), for an environment before switching, and for an unsaved draft in the editor.
- Policies as code: export and import YAML in the `rampart/v1` format that the CLI gate will read. Validation is strict: unknown keys and rules, aliases and duplicate keys are refused.
- Running containers that violate a block policy are flagged ("blocks under strict") on Posture, the Overview and the finding panel. They are never stopped.
- Permissions `policies:read` (everyone), `policies:manage` (global admins), and `policies:assign` and `policies:override` (admins, per environment).

### Changed

- The pre-deploy dialog is now the policy gate. The acknowledged count is the gate's blocking and warning items, which include unscanned images when the policy warns about them.
- Rampart's socket proxy is exempt from `RP-C002` under policies only once verified: the labels, an image pulled from the official repository (registry digest), no published ports, and Rampart reaching Docker through it. Labels or names alone exempt nothing. Quick-try findings are never exempt.
- Dogfood delivers the locally built proxy image through a registry mirror inside the throwaway daemon, so the real verification runs. It also checks that a fresh install gates with `baseline`, that `strict` flags nothing on the compose install, and that `strict` flags only `RP-C002` in quick-try mode.

### Fixed

- A deploy request with an invalid body now gets `400` with the issues, instead of `500`.
- A user's page showed the environment's id in a grant's scope until the page finished loading, and a click made during that time could be lost.
- Long errors in the typed-name confirmation (such as Docker's container ids) now wrap inside the dialog.

## 0.2.0 (2026-12-05)

Installing Rampart takes one command, with nothing to configure.

### Upgrading from 0.1

- **Tags `0.1` and `0.1.x` stay on 0.1.** Nothing changes until you switch to `0.2`: in `compose.yml` (or download the new one), or in your `docker run` command. Your `rampart-data` volume is kept as is.
- **Rampart now serves HTTPS on port 9443**, with a self-signed certificate generated on first start (`/data/certs`), or yours (`/data/certs/cert.pem` + `key.pem`, or `RAMPART_TLS_CERT`/`RAMPART_TLS_KEY`). Port 3000 now listens only inside the container. Publish `9443:9443`, or set `RAMPART_HTTP_PORT=3000` to keep plain HTTP behind a reverse proxy.
- **`DOCKER_GID` is gone.** The socket proxy reads the socket's group itself. Remove `DOCKER_GID` from your environment and `group_add` from your compose file.
- **`RAMPART_URL` is gone, and `BETTER_AUTH_URL` is optional.** Without it, Rampart accepts requests from the origin they were sent to (same-origin), wherever it is reached from.
- **Session cookies are `Secure` on HTTPS**, so everyone signs in once more after the upgrade.

### Added

- Quick try with one `docker run`, Docker socket mounted. Rampart detects it, shows a persistent "Quick-try mode" banner, and Posture flags its own container (RP-C002, RP-C009, RP-C010, RP-C012, RP-C018) with a note and a link to the compose install.
- HTTPS by default on 9443: an ECDSA P-256 self-signed certificate valid 397 days, renewed 30 days before it expires, and reloaded without a restart when you replace the files.
- First run prints a ready-to-open setup link, `https://<host>:9443/setup#token=…`. The token is in the URL fragment, so no proxy or access log sees it. The host is guessed from Docker (and the published port), and a hint is printed when it is a guess.
- `rampart.component` label (`app`, `socket-proxy`) on both images, used to match the documented exceptions.

### Changed

- Both images start as root only to read the Docker socket's group, then drop to an unprivileged user with that group (`setpriv`: no capabilities, no-new-privileges) before running anything else. The app image no longer sets `USER`; the recommended `compose.yml` still runs it as `1000:1000`.
- RP-C008 (runs as root) now looks at the user the main process actually runs as (`docker top`), not only the configured `User`, for every container. A container that starts as root and drops it passes; one configured with a user but running as root is flagged.
- `compose.yml` is shorter, needs no environment variables, and is shown in full in the README.
- The dogfood gate runs both install modes: the compose install (only the socket-proxy exception) and the exact quick-try command (exactly its five findings). It also checks each process's user, groups, capabilities and no-new-privileges flag, and checks the TLS handshake with curl and `openssl s_client`.

### Security

- Better Auth's origin and CSRF checks are explicitly on, including in tests (they were skipped under `NODE_ENV=test`).

## 0.1.3 (2026-12-04)

### Fixed

- Releases publish to Docker Hub repositories that were created on hub.docker.com but have no images yet. Docker Hub's registry reports those as unknown, like missing repositories, so the release now asks the Hub API whether the repository exists and is public. A missing or private repository still stops the release before anything is pushed.

## 0.1.2 (2026-12-04)

> **Not published.** The release stopped before pushing anything: `lo119/rampart` existed on Docker Hub but had no images yet, and the release took that as a missing repository. 0.1.2 has no images in either registry and no GitHub Release. Its changes ship in 0.1.3.

### Fixed

- Fix Docker Hub namespace (lo119): images are `docker.io/lo119/rampart` and `docker.io/lo119/rampart-socket-proxy`, and `compose.yml`, the docs and the release workflow use them. GHCR (`ghcr.io/abdoul54/…`) and the GitHub repository (`Abdoul54/rampart`) are unchanged.

## 0.1.1 (2026-12-04)

> **Not published to Docker Hub.** The release used the wrong Docker Hub namespace (`abdoul54` instead of `lo119`) and stopped before pushing anything, so 0.1.1 has no images in either registry and no GitHub Release. Its changes ship in 0.1.3.

### Added

- Images are now also published to Docker Hub (namespace: see 0.1.2). Docker Hub is now the primary address in `compose.yml` and the docs. GHCR (`ghcr.io/abdoul54/…`) stays as an identical mirror, with the same digests and signatures, for anyone who hits Docker Hub's pull rate limits.
- The images are signed in both registries, and the release checks that both serve the same digest. Provenance and SBOM attestations are keyed by digest, so `gh attestation verify` works with either registry.
- Docker Hub repository descriptions are generated from `DOCKERHUB.md`.

### Changed

- `compose.yml` pulls from Docker Hub by default. To keep using GHCR, set `RAMPART_IMAGE=ghcr.io/abdoul54/rampart:0.1` and `RAMPART_PROXY_IMAGE=ghcr.io/abdoul54/rampart-socket-proxy:0.1`.
- Releases that stop half-way can be resumed with "Re-run failed jobs": a tag that already holds the same digest is accepted, and any other digest is still refused.

## 0.1.0 (2026-12-04)

First release. Rampart is a Docker management UI that shows what is running and what is insecure.

### Added

- **Auth and access:** first-run setup with a one-time token, email and password sign-in, sessions of 8 hours that slide while you're active, and TOTP 2FA (required for admins by default) with backup codes. Roles are admin, operator and viewer, granted globally or per environment, deny by default. Includes user management, invites, reset links, session revocation and a `reset-password` CLI.
- **Environments:** the local Docker engine through a socket proxy, health checks and an environment switcher.
- **Containers:** a live list grouped by risk, inspect, start/stop/restart/remove, live stats, secret-looking env values redacted, and a ⌘K command palette.
- **Audit log:** every mutating request, WebSocket exec and sign-in, in a tamper-evident hash chain. SQLite triggers make it append-only. Includes a viewer and export.
- **Logs and terminal:** streamed container logs and a web terminal (`exec` over WebSocket), Origin-checked, capped per user and closed when access ends.
- **Stacks:** compose stacks you can create, edit, deploy, redeploy and bring down, run as background jobs with live output and a YAML editor. `.env` values echoed by compose are masked.
- **Resources:** images, volumes and networks: list, pull with progress, safe prune and remove, each behind a confirm dialog where you type the name.
- **Posture:** a pure policy engine covering privileged mode, root user, docker.sock mounts, host namespaces, added capabilities, missing limits and healthchecks, writable root filesystems, `latest` tags and plaintext secrets. Findings have a lifecycle (open, accepted with a reason and expiry, fixed), scores per container and stack, and a pre-deploy check for compose files.
- **Scanner:** Trivy image scanning keyed by image digest, CVEs with "fixed in" hints, CVE risk acceptance, and image posture rules. Trivy is pinned and verified by checksum and Sigstore signature.
- **Dashboard:** a fleet overview, posture trend, what changed, recent activity and a first-run checklist.
- **Packaging:** one image for `linux/amd64` and `linux/arm64`. Non-root (1000:1000), read-only root filesystem, tini as PID 1, graceful shutdown within 10 seconds, backup and restore commands. Ships with the recommended `compose.yml` and Rampart's own rebuilt socket proxy image.
- **Release pipeline:** the dogfood gate (Rampart must pass its own scan and posture checks before anything ships). Images are signed keylessly with cosign and carry SLSA provenance and SPDX SBOM attestations. Weekly rebuilds pick up Alpine fixes. CI runs semgrep and zizmor, and Renovate proposes updates under the 7-day (Trivy: 14-day) release-age rule.
- **Project:** AGPL-3.0-only license, a security policy with private vulnerability reporting, contributing guide, and issue and PR templates.

### Changed

- The project was renamed from Bulkhead to Rampart before release. Existing development databases (`bulkhead.db`) are adopted automatically.
