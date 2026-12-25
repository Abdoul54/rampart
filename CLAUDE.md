# Rampart

Open-source Docker management UI focused on DevSecOps. It's an alternative to Portainer CE (frozen at 2.x), and the angle is that it is secure by default: it shows what is running **and** what is insecure.

Tagline: *Hold the line.*

## Stack

- **Monorepo:** Turborepo, pnpm workspaces, TypeScript everywhere (strict)
- **Web:** Next.js, **App Router only** (no Pages Router), Tailwind CSS
- **API:** Hono running on **Node** via `@hono/node-server`. Never edge or serverless: it needs the Docker socket, child processes and long-lived WebSockets.
- **Docker:** `dockerode` over `/var/run/docker.sock` or `DOCKER_HOST` (socket proxy)
- **DB:** Drizzle ORM + **SQLite by default** (Postgres optional later)
- **Auth:** Better Auth (sessions now, OIDC/SSO in Phase 2)
- **Validation:** Zod schemas shared between API and web
- **API client:** Hono RPC (`hc<AppType>`) for end-to-end types. No codegen, no hand-written fetch wrappers.
- **Realtime:** Hono `upgradeWebSocket` (node) + xterm.js in the UI
- **Scanning:** Trivy binary, spawned with `--format json`

## Repo layout

```
apps/
  web/      Next.js UI
  api/      Hono API: Docker, scans, auth, audit
  agent/    (Phase 2) agent for remote hosts: dials out to Rampart over WSS, never listens
  cli/      (Phase 2) CI gate: `rampart deploy --policy strict`
packages/
  shared/   Zod schemas + shared types (the API contract)
  policy/   security rules engine (pure functions, no I/O)
  db/       Drizzle schema, migrations, client
  tunnel/   agent tunnel: HTTP/2 over one WebSocket, the agent's Docker API allowlist, the local endpoint
  ui/       shared React components
```

## Non-negotiable rules

1. **Audit everything that mutates.** Every POST/PUT/PATCH/DELETE route and every WebSocket `exec` goes through the audit middleware. `audit_log` is append-only: no update or delete routes, ever.
2. **Docker is the source of truth.** Never mirror containers, images, volumes or networks into the DB. Query Docker live, and persist only what Docker doesn't know (stacks, scans, findings, policies, users, audit).
3. **Scans are keyed by image digest**, not tag. Never rescan the same digest unless forced or the Trivy DB updated.
4. **Permission check on every route.** Use the RBAC helper, deny by default. Roles: admin / operator / viewer, optionally scoped per environment.
5. **Never log or return secrets.** Redact env vars that look like secrets in API responses and logs.
6. **The policy engine is pure.** `packages/policy` takes container inspect JSON and returns findings. No Docker calls and no DB inside it, so it stays easy to unit test.
7. **Dogfood.** Rampart itself must pass its own default policy, apart from the documented socket-access exception.
8. **Ships as one image.** Next runs as `output: 'standalone'` on an internal port, and Hono owns the public port (`/api/*`, `/ws/*`, everything else proxied to Next). The API process supervises Next (spawns it, restarts it with backoff, stops it on shutdown, reports it in `/api/health`); tini is PID 1. No s6-overlay: it needs a writable `/run`, and the image runs non-root on a read-only root filesystem.

## Data model (MVP)

- `users`, `roles`, `user_roles` (with optional `environmentId` scope)
- `environments`: id, name, type (local | agent | ssh), endpoint, status, lastSeenAt, policyId (default `baseline`)
- `stacks`: id, environmentId, name, composeYaml, gitRepo?, gitRef?, deployedAt, policyId? (overrides the environment's), policyOverrideId?, deployOverrideId?
- `scans`: id, environmentId, imageRef, imageDigest, scanner, status (queued | scanning | done | failed | cancelled), startedAt, finishedAt, lostConnections (an agent's, while its image was read), summary (json)
- `vulnerabilities`: id, scanId, cveId, pkg, installedVersion, fixedVersion, severity
- `findings`: id, environmentId, targetType, targetRef, ruleId, severity, status (open | accepted | fixed | removed), acceptedBy?, reason?, acceptedUntil?, imageId/imageRef (image rules), secrets/acceptedSecrets (json, rule id + path, never the value) (history in `finding_events`)
- `policies`: id, name, spec (json: mode warn | block, blocking severities, per-rule actions, unscanned images), custom only (built-ins `baseline`/`strict` live in `packages/policy`)
- `policy_overrides` (append-only, like `audit_log`): break-glass deploys and weaker stack policies, with reason, user, policy fingerprints and items
- `audit_log`: id, userId, action, targetType, targetRef, envId, metadata (json), ip, createdAt
- `agents`: environmentId, publicKey (Ed25519, the agent's only credential; kept when revoked), keyFingerprint, enrolledAt, revokedAt, mode/version/protocol/hostname/remoteAddress (the agent's own report: display only, its allowlist enforces the mode), lastConnectedAt, firstConnectedAt, seenAddresses (json, IPv6 by /64, the 16 most recent). Tunnel state is live, never stored. Connections are audited (`agents.connected`) only when first after an enrollment or from an unseen address (also notified, `agent.new_address`)
- `agent_enrollments`: one-time tokens `rpa_<id>.<secret>`: only SHA-256(secret), compared in constant time; single use, 1 h, a new one voids the unused ones; createdBy, usedAt, usedFromIp
- `stack_job_logs`: output of compose jobs (id = the job id in the audit rows), saved every 3 s while they run and at the end, so a crash keeps it (rows still `running` at startup become `interrupted`); scrubbed of the stack's .env secrets line by line; the last 10 per stack, 256 KiB each (the end is kept); removed with the stack

## Modules and build order

### Phase 1: MVP (build in this order)
1. **Auth & Access**: login, sessions, roles, permission helper
2. **Environments**: local socket first, health check
3. **Containers**: list, inspect, start/stop/restart/remove, live stats
4. **Audit Log**: middleware + viewer (built early so later modules log from day one)
5. **Logs & Terminal**: streamed logs, `exec` over WebSocket
6. **Stacks**: compose create/edit/deploy/redeploy/down
7. **Resources**: images, volumes, networks (list, pull, prune, remove)
8. **Posture**: rules → findings → score per container/stack
9. **Scanner**: Trivy job queue, CVEs by digest, "fixed in" hints
10. **Dashboard**: overview of hosts, containers, open findings, criticals, recent activity

### Phase 2: DevSecOps depth
Build in this order:
1. **Policies & Gates**: warn/block, accept risk with a reason, break-glass override
2. **Notifications**: webhook, Slack/Discord, email
3. **Agent**: multi-host
4. **CLI / CI Gate**: reads the same policy YAML as the API
5. **Audit**: anchor the chain head externally (syslog/webhook) and a retention setting
6. **Secrets**: detect + encrypted store
7. **SSO** (OIDC)
8. **Git Sync**
9. **Terminal session recording**: opt-in setting, off by default
10. **`-slim` image tag** without Trivy that installs the pinned, verified scanner (scripts/trivy.lock) on first use

### Phase 3: Differentiators
AI Assistant (explain findings, diagnose crashes) · Runtime Detection (Falco-style) · Compliance Reports (CIS Docker Benchmark, SBOM, PDF)

**Don't build Phase 2/3 features until Phase 1 is done**, unless explicitly asked.

## Posture rules (initial set)

Flag on container inspect:
- `Privileged: true`
- running as root (no `User`, or `User` = 0/root)
- `/var/run/docker.sock` mounted
- `NetworkMode: host`, `PidMode: host`, `IpcMode: host`
- added capabilities (`CapAdd`), especially `SYS_ADMIN`, `NET_ADMIN`
- no memory or CPU limits
- no healthcheck
- writable root filesystem (`ReadonlyRootfs: false`) → low severity
- image tag `latest` or no tag
- plaintext secret-looking env vars (`*_PASSWORD`, `*_SECRET`, `*_TOKEN`, `*_KEY`)

Each rule has: `id`, `title`, `severity` (critical | high | medium | low), `summary`, `description`, `remediation`, and optionally `technical`. Write `summary` (what it means, one sentence), `description` (why it matters) and `remediation.text` (how to fix it) for someone who isn't a security specialist: no jargon (namespaces, capabilities, seccomp…), a concrete consequence. The precise detail goes in `technical`. A test enforces it.

## UI design

Dark, dense, quiet, with chrome in liquid glass: the controls float as glass above an opaque content slab. Colour is reserved for meaning (risk, status), not decoration.

- **Fonts:** Onest for the UI (13px base, 500 for emphasis). Martian Mono for anything technical: container names, images, digests, CVE IDs, ports, env names, set at `font-stretch: 87.5%` (its width axis) so names fit dense rows; xterm can't stretch, so the terminal uses it at 12px. Both are self-hosted via Fontsource (`@fontsource-variable/onest`, `@fontsource-variable/martian-mono/standard.css`, imported in `packages/ui/src/styles/globals.css`). Never use `next/font/google` or any Google Fonts URL: no third-party requests at build or runtime, and builds must work offline.
- **Colours ("Deep hull"):** tokens live in `packages/ui/src/styles/globals.css`; use the tokens, never raw hex in components (xterm's theme is the one copy, it can't read CSS variables).
  - Surfaces: background `#06080C`, main panel `#0B0F15`, group header `#10151D`
  - Borders: `#18202B` (strong `#243041`), row divider `#121821` between 40px list rows
  - Text: primary `#E6EAF0`, muted `#8C98AA` (never dimmer for readable text), disabled `#5B6573` (disabled controls only: 2.8–3.4:1, which WCAG allows for inactive components; never placeholders or helper text)
  - Accent: `#7357F6` (white text on it 4.75:1), hover `#6A4DF0`, pressed `#5B3FD9`, subtle `#1B1A37` for selected rows, the active nav item and accent badges. Primary buttons, the active state, focus rings and the score bar.
- **Colour rules:**
  - Violet is the only brand colour. It's for fills, borders, focus rings and icons, never text: as text it reaches only 3.5–4.2:1. Links are foreground text with a violet underline.
  - Severity colours are never decorative: they only ever mean the severity of a finding or a CVE, always next to a label.
  - Something that failed or needs a look has its own names, `error` and `warning`, always with an icon and words: `ErrorText` / `WarningText` (`packages/ui/src/components/notice-text.tsx`), or `Alert` (`destructive`, `warning`), which bring the icon. A status dot next to its label may use `bg-error` / `bg-warning`. `destructive` is for the buttons and menu items that destroy something. Never `severity-*` for any of these; `apps/web/lib/severity-colours.test.ts` enforces it.
  - In lists, `bg-primary-subtle` means selected (`aria-selected`). The j/k cursor is a neutral outline (`CURSOR_ROW`), shown while the keyboard leads.
  - Any new text colour must pass 4.5:1 on every surface it can sit on (including `#1B1A37`). Check it before adding it.
- **Severity** (always shown with a label, never colour alone): critical `#F2777A` · high `#F0A35E` · medium `#E3C55B` · low `#6FA8FF`
- **Notices** (always with an icon and words): error `#F2777A` · warning `#E3C55B`
- **Status dots:** running `#3DCB8C` · restarting `#F0A35E` · exited `#5B6573`
- **Layout:** two floating panes over the light field, both with a 16px radius (`--radius-panel`) and a specular rim instead of a border: the sidebar (nav + ⌘K search) in thin glass, and the main panel as the slab. Below `md` the slab is the whole screen and the sidebar a sheet. Lists are 40px rows grouped by risk, not cards. Numbers go in a thin summary strip, not big KPI cards.
- **The Line:** `PageHeader` carries it on every page: the open findings' counts after the title and a 2px line along the bottom edge, as long as the distance to a perfect score and split by severity (`lineStops`). It covers the current environment; outside one, the counts are summed over readable environments and the length and score come from the worst one, named (never a mean). Below `md`: no line, a labelled critical chip when criticals > 0. The overview shows the score as a dial (`ScoreDial`) instead of a bar.
- **Unreachable API:** the presence socket (`/ws/presence`, `ConnectionWatch`) drives TanStack's `onlineManager`. While reconnecting, queries pause, `guardedFetch` refuses requests without sending them, clicked links wait, and `ReconnectingStrip` says so. Never show raw 500s or error toasts for an outage: failures go through `reportError` (`lib/report-error.ts`), never a bare error toast. A presence socket that is refused while the API answers (too many tabs) is not an outage. Actions that change the host are off meanwhile and say why (`useHostBlocked`). Presence sockets have their own connection budget, apart from logs, terminals and jobs.
- **Live updates:** the same socket carries "what changed" messages (`{type: "containers" | "jobs", envId}`, sent with `SocketRegistry.notify`, which checks the permission per user like a route), never data: the page invalidates its queries and refetches through the API. Container events come from posture's Docker events watcher; jobs (deploys, pulls, bulk actions) from `JobRunner.onChange`.
- **Narrow screens:** below `md` the sidebar is a sheet from the left (`MobileMenuButton` in the header) and the main panel is full width. On touch (the `touch:` variant: below `md` or a coarse pointer) every control, row and link is at least 44px. Lists keep their essential columns below `md` (status, name, one key value: `NarrowColumns` / `max-md:` classes) and a tapped row opens its detail; detail pages use `DetailTabsList` (sticky, scrolls sideways); sheets are full width. `e2e/flows/viewport.mjs` checks all of it at 390 and 768px.
- **Components:** shadcn/ui, restyled to these tokens. Tables use TanStack Table, server data uses TanStack Query.
- **Materials (liquid glass):** utilities in `packages/ui/src/styles/glass.css`; use them, never ad-hoc translucency. Chrome floats, content doesn't.
  - Light field: a dim violet/indigo glow fixed behind the hull (`--light-violet`, `--light-indigo`), so glass has something lit behind it.
  - `glass-thin`: the sidebar. `glass-slab`: the main panel, 92% opaque so rows, logs, terminal and editors keep 4.5:1 and long lists pay for no blur. `glass-overlay`: menus, selects, dialogs, sheets, ⌘K, toasts and the Activity island, blurred over what moves behind them. `glass-control`: outline/secondary buttons, toggles and the tab list (a translucent fill, lit along the top). `glass-rim`: the specular edge (needs a positioned element). The primary button stays solid violet with a lit top edge. Also `.material-bar` (sticky column headers) and `.scrim`.
  - Content is never glass: rows, tables, logs, editors and the terminal sit on the slab.
  - Every material turns solid under `prefers-reduced-transparency` and `prefers-contrast: more` (and overlays without `backdrop-filter` support), with the rim as a plain border.
- **No:** emoji, coloured left-border cards, big rounded "SaaS" cards, decorative gradients. Gradients exist only in the light field and the glass's own sheen and rim: never on text, never as a fill on content, never in severity colours.
- **Bulk actions:** lists are `ResourceTable`; pass `selection` (`useSelection`) only to users who may act, plus a `BulkBar`. What a bulk action leaves alone, and why, is decided in `packages/shared/src/bulk.ts`, used by both the dialog and the API (which decides again per item). Docker ones are jobs (`BulkService`, one per environment, 4 at a time), with permissions checked again before each item and an audit row per item plus a summary. Destructive ones list every name and take a typed word; only what the dialog listed is sent. Never take Rampart's own resources or an environment's agent in bulk.
- **Motion:** tokens and surface classes live in `packages/ui/src/styles/motion.css` and `globals.css`; use them, never inline curves or durations.
  - Decide first whether it should move: anything opened by keyboard or used 100+ times a day (⌘K, shortcuts, j/k) has no animation. Motion has a purpose (feedback, where something came from, a state change), never decoration.
  - Only `transform` and `opacity`. Curves: `ease-out` (`--ease-out`, the strong curve) for enter/exit, `--ease-drawer` for sheets, never `ease-in`. Durations: 120 / 180 / 240 ms (`--duration-fast|base|slow`); exits are quicker than entrances.
  - Popovers and menus grow from their trigger; dialogs stay centred; sheets enter and leave by the same edge. CSS transitions (interruptible) for overlays, not keyframes.
  - Springs (Motion, `m.*` under `LazyMotion` + `domAnimation`, presets in `packages/ui/src/lib/motion.ts`) only for interruptible or momentum-driven motion. No bounce unless a gesture carried momentum (the Activity island is the one exception). Layout animations (`layout`, `layoutId`) only inside `MotionLayoutProvider` (domMax): today the sidebar indicator and the Activity island.
  - Rolling digits only for summary numbers (score, summary strip, The Line). Never inside table cells or rows that refresh.
  - List rows stagger in (`useRowStagger`, 30 ms apart, capped at 10) on a list's first load only, never on refetch, sort, filter or a row added later. Status dots pulse (`.status-pulse`) only for something changing right now (restarting, removing, reconnecting).
  - Loading is a `Skeleton` in the shape of the content (not a spinner; `components/skeletons.tsx` for details, sheets and dialogs; a spinner only inside a button whose action is running) and says what is loading; long waits also say roughly how long (the vulnerability DB download). Page navigations show the next page's title and skeleton after 150ms (`RouteTransition`, fed by `onRouterTransitionStart` in `instrumentation-client.ts`). No `loading.tsx`: its Suspense boundary lets the sidebar's queries fill the cache before the streamed page hydrates, which breaks hydration.
  - Every list has an empty state (`EmptyState`): what the list holds, and the one action that fills it. When filters hide everything, the action clears them instead.
  - `prefers-reduced-motion`: fades stay, movement goes. E2E flows run with reduced motion.
- **Lists and keyboard:** the row the cursor is on has the focus (one Tab stop per list), its name is a real link (`RowLink`, `hrefOf`), so Ctrl+click and the middle button open a tab. Shortcuts: `j`/`k`, `Enter`, `/`, `Esc`, `x` to select, `b` for the bulk bar; none of them while typing. A closing dialog or sheet returns the focus to what opened it (`useOpener`), unless the focus has gone somewhere else while it faded out (⌘K, another dialog). Focus is always visible: `FOCUS_ROW` on rows and links, a solid ring on controls.
- **Unsaved work:** every editor uses `useUnsavedGuard`; navigation in code goes through `useGo`, which asks first and waits out an outage.
- **Required:** a ⌘K command palette (Phase 1), keyboard shortcuts for common actions, and a confirm dialog that requires typing the name (in bulk: the word `remove` or `disable`, under the full list of names) before any destructive action (remove, prune, down). Kill asks once, without typing.

## Skills to use

When relevant, load: `turborepo`, `nextjs`, `shadcn`, `create-auth`, `better-auth-best-practices`, `better-auth-security-best-practices`, `docker-compose-patterns`, `docker-build-strategies`, `docker-destructive-guardrails`, `tanstack-query`, `tanstack-table` and `semgrep` (scan our own code before each PR).

Don't use the Vercel deploy/runtime skills or the Expo skills: Rampart is self-hosted on Node. For UI work, follow the **UI design** section above rather than generic design-taste skills.

## Conventions

- Feature folders in the API: `apps/api/src/modules/<module>/{routes,service,schema}.ts`
- Web routes mirror modules: `apps/web/app/(dashboard)/<module>/...`
- Server components by default; `"use client"` only where interactivity needs it
- Long-running Docker operations stream progress (pull, deploy, scan); don't block requests
- Tests: Vitest. `packages/policy` needs unit tests for every rule.
- Conventional commits (`feat(scanner): ...`)
- All tabs of a browser share one session cookie, so a page says who it was loaded for with every request and stream (`PAGE_USER`, `apps/web/lib/page-user.ts`), and the session middleware refuses it with `session_changed` when the session is someone else's. Browser requests go through `guardedFetch` and sockets through `wsUrl`, never a bare `fetch` or `WebSocket`.
- Every 500 is logged once, by `logServerError` (`apps/api/src/lib/server-errors.ts`; the UI server's by `apps/web/instrumentation.ts`): route pattern, request id (`X-Request-Id`), stack. Never print a caught error object whole: `describeError` (`packages/shared/src/server-log.ts`) keeps a message only when its kind can't quote input.
- A problem in an image (the `RP-I` rules) is one finding to people and one row per service in the DB: group with `groupFindings` / `countGroups` (`packages/shared/src/finding-groups.ts`) wherever findings are listed, counted or notified, never by hand. Scores use the rows, ungrouped (`scoreCounts` splits The Line). Accepting `RP-I004` stores the secrets it covers; `acceptanceCovers` (`packages/policy/src/secrets.ts`) decides, for the evaluator and the deploy gate alike.
- An agent's scans wait in the queue while it isn't connected (`ready` in `ScanQueue`); only an export or inspect that broke counts as a lost connection. At shutdown the scanner stops before the tunnels close. Anything else that drops or takes over a waiting scan goes through `ScannerService`.
- Agent environments: their endpoint is a unix socket in `<data>/agents` that forwards over the agent's tunnel, so dockerode and compose work unchanged. The mode an agent reports is display only: Rampart refuses up front and the UI disables what a read-only agent would refuse (`requireWritable`, with the reason in text, not only a tooltip), but the agent's allowlist is the enforcement point. Bulk reads on an agent go through a per-agent pacer (`apps/api/src/lib/pacer.ts`, `AGENT_PACE`: 8 in flight, 50/s) under the tunnel's limits. The agent's own container (`isAgent`) needs force behind a dedicated confirm to stop/restart/kill, and the environment's name to remove. Commands shown in the UI come from `@rampart/shared` (`agentCommands`), which a test checks against README and `compose.agent.yml`.
- E2E: scans use `e2e/trivy-stand-in.mjs`, which finds what an image's `rampart.e2e.*` labels say. `e2e/stack.sh up` also starts a second dind as the agent's host, with the agent image tagged as the UI names it; each flow needs a fresh stack.

## Deployment

- One image (`Dockerfile`), `linux/amd64` and `linux/arm64` (buildx builder `rampart-builder`). Base `node:<version>-alpine` pinned by digest; Node is pinned to one LTS everywhere (`.nvmrc`, root `engines`, Dockerfile). Runtime has only the files the code loads: the API bundle traced with `@vercel/nft` (`apps/api/scripts/standalone.mjs`; `pnpm deploy` would pull optional peers like next/react) and Next standalone. No npm/corepack/yarn, no sharp (`images.unoptimized`). JS is built once on `$BUILDPLATFORM`; only the runtime stage runs per architecture.
- The agent is a second image (`docker/agent/Dockerfile`, context the repo root, `lo119/rampart-agent`): the same pinned node alpine, one bundled `agent.mjs` (no node_modules), flattened into one layer without npm/corepack/yarn/headers, `drop-privileges` to 1000:1000 with the socket's group, read-only, no `EXPOSE` (it dials out). Published, gated, signed and rebuilt with the other two; the Docker Hub repository must exist (public) before its first release.
- Runs as 1000:1000 (no `USER` in the image: the entrypoint `drop-privileges 1000:1000` starts as root only to read the Docker socket's group, then `setpriv` drops to 1000:1000 with that group, no capabilities, no-new-privileges; the socket proxy does the same as 65534) on a read-only root filesystem with `/tmp` as tmpfs: anything that writes (HOME, DOCKER_CONFIG, Next's cache) points at `/tmp`; persistent and large files (DB, auth secret, stacks, Trivy DB and scan exports) live in the `/data` volume.
- Exposes one port (9443, HTTPS: self-signed cert generated in `/data/certs` on first start, or the user's). 3000 is the internal HTTP listener on 127.0.0.1 (Next proxying, healthcheck); `RAMPART_HTTP_PORT` adds a public plain-HTTP listener for reverse proxies. tini runs under drop-privileges (reaps Trivy and compose children). `HEALTHCHECK` hits `/api/health`. `LABEL rampart.self=true`, `rampart.component=app|socket-proxy`, plus OCI labels.
- Ships the docker CLI and compose plugin (copied from a digest-pinned `docker:<v>-cli`): stacks run `docker compose` (spawned without a shell, minimal env). Trivy is installed from `scripts/trivy.lock` with `--require-signature` (cosign only in the build stage).
- SIGTERM: stop accepting, close sockets (`server_shutdown`), end exec sessions (`exec.ended` reason `api_shutdown`), abort scans back to queued, stop Next, checkpoint and close the DB, all within Docker's 10 s stop timeout.
- The recommended `compose.yml` runs the socket proxy and points Rampart at it via `DOCKER_HOST`, instead of mounting the raw socket. The proxy is our own image (`docker/socket-proxy`: `tecnativa/docker-socket-proxy` pinned by digest + `apk upgrade`, same config), rebuilt every release. `scripts/dogfood.sh` builds the three images, runs that compose file on a throwaway dind and fails on fixable critical/high CVEs, secrets, or any finding but RP-C002 on socket-proxy. It then enrolls the agent on a second dind and runs it with `compose.agent.yml` (full) and the documented `docker run` (read-only): only RP-C002 on the agent, exempt because Rampart verified it, and read-only refuses a restart. Then it runs the documented quick-try `docker run` (socket mounted) and requires exactly RP-C002, RP-C009, RP-C010, RP-C012, RP-C018 on rampart, each with the quick-try note. CVEs with no upstream fix, or whose fixed release is still too new to pin (see Releasing), go in `scripts/dogfood-allow.json` (exact CVE + package + file, a reason that names the fixed release, an expiry of days to weeks), applied through Rampart's own risk acceptance; never loosen the gate itself.
- License: AGPL-3.0-only (`LICENSE`, `"license"` in every package.json).

## Releasing

The steps are in CONTRIBUTING.md ("Releasing"); these are the parts that are easy to get wrong.

- **Versions (0.x):** new features → minor (`0.6.0`); fixes, pin bumps and allow-list changes → patch (`0.6.1`).
- **Tags:** `X.Y.Z` and `X.Y.Z-rN` never move; `X.Y` follows the newest patch and rebuild of its minor; `latest` is the same image for the newest release of all (release.yml's `newest`) and never moves back. Docs and compose files use `X.Y`, never `latest`: our own RP-C013 flags it.
- **Rebuilds use the tag, not `main`.** The weekly rebuild (Mondays) runs `release.yml`, `scripts/dogfood.sh`, `scripts/dogfood-allow.json` and the Dockerfiles as they were at the latest release tag. A new allow-list entry or pin on `main` protects the rebuilds only after a release ships it, so cut one before the next Monday. An allow-list entry that expires fails the rebuilds until a patch release moves the pin.
- **Release-age rules:** Trivy is pinned only once a release has been public for 14 days with no advisory (`scripts/trivy.lock`); Renovate and pnpm wait 7 days (`minimumReleaseAge`). Never bypass them to clear a CVE: accept it in the allow-list until the fixed release is old enough.
- **The release PR** (`chore(release): X.Y.Z`, like #11 and #16) touches:
  - `CHANGELOG.md`: keep an empty `## Unreleased`, then `## X.Y.Z (date)` with a one-line summary, `### Upgrading from <previous minor>` (the tag switch, migrations), and a `### Security` section when there is one.
  - `version` in `apps/api`, `apps/web` and `apps/agent` (release.yml checks all three).
  - The minor tag in `compose.yml` and `compose.agent.yml` (`dogfood.test.ts` checks both), README, `DOCKERHUB.md`, `docker/socket-proxy/DOCKERHUB.md` and `docker/agent/DOCKERHUB.md`, including the cosign identity regex (`v0\.Y\.[0-9]+`) and the `vX.Y.Z` raw links.
  - README's "From 0.Y" upgrade notes: add one for the previous minor and point the older ones at the new tag.
  - `SECURITY.md`'s supported-versions table, CONTRIBUTING.md's examples, and the version in the Dockerfile's header comment.
  - Leave `cpus: "0.5"` alone: it's a CPU limit, not a version.
- **Tagging publishes.** `git tag -s vX.Y.Z -m "Rampart X.Y.Z"` on the release PR's merge commit on `main` (signed with the maintainer's SSH key), then `git push origin vX.Y.Z`. That starts `release.yml`, which pushes immutable images to Docker Hub (`lo119`) and GHCR and creates the GitHub Release: ask before pushing a tag, and check `git tag -v` first.
- **Lost commits:** before a release PR is merged, run `node scripts/lost-commits.mjs --base HEAD --local` on every machine with work on it; CI runs it without `--local` on the release PR and weekly (`lost-commits.yml`, which opens a `lost-commits` issue). Work pushed after its PR was merged needs a new PR. Report a commit as done only with where it is: local only, pushed, or in `main`.
- PRs merge with **Create a merge commit**, never squash or rebase: both rewrite the commits, which drops their signatures. The weekly rebuild opens a `rebuild-failed` issue when it fails; close it once a release fixes the cause.