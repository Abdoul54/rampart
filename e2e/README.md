# Browser end-to-end flows

Scripted browser runs ([playwright-core](https://playwright.dev), Chromium) through the
main user journeys. Each flow prints one line per check, saves screenshots, and exits
non-zero if any check fails.

They are run by hand before a release or after UI work. **They are not part of CI.**

| Flow        | What it covers                                                                                                                                                                          |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `setup`     | The setup link: the token is prefilled and dropped from the address bar, the first admin is created, the session cookie (Secure over HTTPS), the quick-try banner, and `/setup` closing |
| `users-2fa` | Admin 2FA grace and enrolment, sign-in with a code and a backup code, ⌘K invite, accepting a link, a live demotion and session revocation, last-admin protection, disabling a user      |
| `palette`   | Containers list (filters, search, grouping, j/k), secret masking and Reveal, Stop, ⌘K start, the Rampart-itself and typed-name confirmations, a viewer's disabled actions               |
| `policies`  | Built-in and custom policies, dry runs, a deploy blocked by `strict`, break-glass, a weaker stack policy, accepting the risk from the gate                                               |
| `notifications` | Settings → Notifications, the BETTER_AUTH_URL notice, allowing a private host (loopback refused), a webhook channel with its signing secret shown once, Send test to a receiver on the LAN that checks the signature, write-only secrets after a reload, the metadata address blocked, ⌘K, audit rows, typed-name delete |
| `ux-fundamentals` | Empty lists on a new install (what they are and the action that fills them), the first-run checklist's scan step, a deploy that fails: its exit code and "View log" on the stack, the kept output after a reload, and the audit row's Log link |
| `overview` | The Line in the header (counts match the posture, the length is the distance to 100, no reload needed when a critical appears), host counts that follow a container started outside Rampart or stopped through it within a second, the score dial, the first-day trend and "What changed", the critical chip on a phone, and with two environments the fleet and a global page (summed counts, the worst one's line, named) |
| `lists` | Rows stagger in on a list's first load and never again (a refetch, a filter or a new row just appears), a restarting container's dot pulses and a running one's doesn't, summary strips roll their numbers while rows don't, and the posture keeps its rows during a filter change |
| `viewport` | 24 pages at 390×844 and 768×1024 (touch, reduced motion): no sideways page scroll, nothing cut off at the panel's edges, no overlapping header items, tap targets of at least 44px, lists that fit a phone without a sideways swipe and rows that open their detail, sheets that take the whole phone screen; the sidebar sheet (opens from the left, keeps focus inside, Escape returns it, links close it), the critical chip and the Activity island's bottom pill. Screenshots per width |
| `sessions` | A page with only the presence socket open goes to log in when its session ends: an admin revoking all of the user's sessions or one, the `reset-password` CLI (needs `--data-dir`), the account disabled; and a page whose browser now holds another user's session reloads instead of carrying on as them |
| `crash-recovery` | A deploy killed mid-pull: the API is SIGKILLed (`e2e/stack.sh crash-api`) and started again; meanwhile the page shows "Reconnecting to Rampart…" with no 5xx in the console, and the strip clears itself; the stack keeps the output saved up to then, marked interrupted, the audit row is closed, the log says where it stops, and a new deploy can start |
| `motion-tour` | Not a test so much as a recording: animations on, a Playwright video of the sidebar indicator and route transitions, the tab indicator, and the Activity island (a pull and a deploy at once, the panel with live output, Escape, the finished state, folding away). Saved as `e2e/.shots/motion-tour/motion-tour.webm`. If the stack's deploy fails, it prints the kept output |

All flows except `motion-tour` run with `prefers-reduced-motion: reduce`, so transitions can't
race the checks.

## Prerequisites

- Docker on the host (only used to run one `docker:dind` container)
- `pnpm install` at the repo root
- A Chromium for playwright-core, once:

  ```sh
  pnpm --filter @rampart/e2e exec playwright-core install chromium-headless-shell
  ```

  Or point at a Chromium you already have with `--chromium /path/to/chrome` or
  `E2E_CHROMIUM=/path/to/chrome`.

## Run a flow

Every flow starts from an empty install (it creates the first admin), so each one needs a
fresh stack:

```sh
pnpm e2e:stack up        # dind + API + web on a new data dir; prints the setup token
pnpm e2e policies        # or: setup, users-2fa, palette, notifications, ux-fundamentals, overview, lists, viewport, sessions, crash-recovery, motion-tour
pnpm e2e:stack down      # stops everything, removes the dind container and the data
```

`e2e/stack.sh up` starts:

- **Docker**: a `docker:dind` container named `rampart-e2e-dind` (label `rampart.e2e=1`),
  reachable at `tcp://127.0.0.1:23751`. Flows create and remove containers only there,
  never on the host's daemon.
- **API**: `apps/api` with `tsx`, on `:3000`, with `DOCKER_HOST` pointing at dind and its
  data in `e2e/.stack/data`.
- **Web**: `apps/web` with `next dev`, on `:3001`. Browse it at <http://localhost:3001>.

It writes the URLs, the setup token, the Docker host and the data dir to `e2e/.stack/env`,
which `pnpm e2e` reads. Logs go to `e2e/.stack/api.log` and `e2e/.stack/web.log`.
`e2e/stack.sh status` shows what's running.

Change the ports with `E2E_API_PORT`, `E2E_WEB_PORT` and `E2E_DIND_PORT`. If your Docker
credential helper fails on anonymous pulls, set `DOCKER_CONFIG` to a folder with an empty
`config.json`.

Screenshots go to `e2e/.shots/<flow>/`. When a flow stops on an error, it also saves
`error-<n>.png` for every open page.

## Options

`pnpm e2e <flow> [options]` (or `node e2e/run.mjs <flow> [options]`). Each option overrides
the value from `e2e/.stack/env`:

| Option                  | Used by                     | Meaning                                                                        |
| ----------------------- | --------------------------- | ------------------------------------------------------------------------------ |
| `--base-url URL`        | all                         | Where the UI is served (default `http://localhost:3001`)                       |
| `--token TOKEN`         | all                         | The setup token the API printed                                                |
| `--setup-url URL`       | `setup`                     | The whole printed link, `https://host:9443/setup#token=…` (instead of `--token`) |
| `--expect-banner yes\|no` | `setup`                   | Check the quick-try banner is shown (`yes`) or not (`no`)                      |
| `--docker-host URL`     | `users-2fa`, `palette`, `policies` | The daemon Rampart manages, for seeding containers                      |
| `--data-dir DIR`        | `users-2fa`, `sessions`     | Rampart's data dir: storage checks, and ageing an admin's 2FA grace period     |
| `--out DIR`             | all                         | Screenshot folder (default `e2e/.shots/<flow>`)                                |
| `--chromium PATH`       | all                         | Chromium executable (or `E2E_CHROMIUM`)                                        |
| `--headed`              | all                         | Show the browser                                                               |

Without `--data-dir`, `users-2fa` skips the storage checks and the past-grace admin.

## Without the stack script

Run the pieces yourself, with any free ports:

```sh
docker run -d --privileged --name rampart-e2e-dind --label rampart.e2e=1 \
  -e DOCKER_TLS_CERTDIR= -p 127.0.0.1:23751:2375 docker:29-dind

cd apps/api && NODE_ENV=development PORT=3000 RAMPART_DATA_DIR=/tmp/rampart-e2e \
  RAMPART_HTTPS_PORT=0 DOCKER_HOST=tcp://127.0.0.1:23751 \
  NEXT_INTERNAL_URL=http://127.0.0.1:3001 \
  BETTER_AUTH_TRUSTED_ORIGINS=http://localhost:3001,http://127.0.0.1:3001 \
  pnpm exec tsx src/index.ts          # prints the setup link

cd apps/web && API_INTERNAL_URL=http://127.0.0.1:3000 PORT_API=3000 \
  pnpm exec next dev --port 3001

pnpm e2e policies --base-url http://localhost:3001 --token <token> \
  --docker-host tcp://127.0.0.1:23751 --data-dir /tmp/rampart-e2e
```

## Against a built image

The `setup` flow is the one worth running against the real image, because it checks HTTPS,
the Secure cookie and the quick-try banner:

```sh
# The quick-try run (socket mounted): the banner is expected
pnpm e2e setup --setup-url 'https://localhost:9443/setup#token=…' --expect-banner yes

# The compose install (socket proxy): no banner
pnpm e2e setup --setup-url 'https://localhost:9443/setup#token=…' --expect-banner no
```

Start the image on a machine (or dind) you can throw away, for example with the quick-try
`docker run` from the main README, and use the link it prints in `docker logs rampart`
before anyone opens it. Don't point the other flows at an install you care about: they
create users, stacks and containers, and remove some.

## Notes

- The API allows 5 password sign-ins in a row per IP, then needs a quiet minute. The flows
  pace themselves (`Run.signInSlot`), so `users-2fa` pauses for about a minute partway
  through.
- Flows check the UI's accessible names (roles, labels), so renaming a button or a heading
  can break them. That is usually intended: update the flow with the change.
- `playwright-core` is pinned. Renovate updates it once a release is 7 days old, like every
  dependency here.
