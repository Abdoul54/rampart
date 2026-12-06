# Dependency alerts vs image scan results

Two tools report vulnerable dependencies for Rampart, and they look at different things. A long list in one doesn't mean the other is wrong.

| | Repository alerts | Image scan |
| --- | --- | --- |
| Tools | GitHub Dependabot, `pnpm audit` | Trivy, in the dogfood gate (`scripts/dogfood.sh`) and in Rampart's own scanner |
| Reads | `pnpm-lock.yaml`: every package any workspace installs, including lint, build and test tooling | The published image: Alpine packages, the npm packages that ship, and the Go binaries (docker CLI, compose plugin, Trivy) |
| Misses | Go binaries and Alpine packages, which aren't in the lockfile | Anything that doesn't ship |

What ships is small on purpose:

- **API:** the API bundle plus exactly the files it loads (`apps/api/scripts/standalone.mjs`, traced with `@vercel/nft`).
- **Web:** Next's standalone output.

No eslint, no drizzle-kit and no build tooling reaches the image. `pnpm audit --prod` doesn't tell you what ships either. It counts optional peers that pnpm installs as production dependencies; for example, drizzle-kit is an optional peer of better-auth.

To check whether a package ships, search the image:

```sh
docker run --rm --entrypoint sh <image> -c 'find / -xdev -type d -path "*/node_modules/<package>"'
```

## How alerts are handled

- **Shipped, fixable, critical or high:** the dogfood gate fails the release. If no upstream release has the fix yet, the exception goes in `scripts/dogfood-allow.json`, with the exact package and file, a reason and an expiry.
- **Dev, build or test only:**
  - Fix it with a normal upgrade, or with a scoped pnpm override in `pnpm-workspace.yaml`. Each override has a comment saying why, and is removed once the parent's own range resolves to a fixed version.
  - The 7-day release-age rule still applies. A security release that can't wait goes in `minimumReleaseAgeExclude`, pinned to its exact version, with a reason.
  - What can't be fixed yet is listed below with the date it can be.

## Current status (2026-12-06)

Dependabot reported 27 alerts on `main`: 1 critical, 21 high, 4 moderate and 1 low. They came from 5 package versions, and **none of them ships in the image**.

| Package | Alerts | Where it comes from | In the image | Status |
| --- | --- | --- | --- | --- |
| cross-spawn 7.0.6 | 1 critical, 2 high (Windows only) | eslint | No (lint) | Fixed: override to 7.1.2 |
| tar 7.5.24 | 19 high, 1 moderate | `@vercel/nft` → `@mapbox/node-pre-gyp` | No (build-time tracing; node-pre-gyp loads tar only in commands nft never runs) | Fixed: override to 8.0.2 |
| esbuild 0.18.20 | 1 moderate (dev server) | drizzle-kit → `@esbuild-kit/*` (deprecated, declared but never loaded) | No | Fixed: override to 0.25.12, drizzle-kit's own version |
| minimatch 10.2.6 | 2 moderate | eslint | No (lint) | Fixed: eslint 10.9.1 → 10.16.0 |
| minimatch 11.0.9 | 1 low | eslint, `@vercel/nft` → glob | No (lint, build) | Open: the fix (11.0.10) is younger than 7 days. It can be installed from 2026-12-07 19:39 UTC with `pnpm update -r minimatch` |

What the image scan sees: Trivy 0.76.2, on the 2026-12-06 database, scanning the image built from `main`.

| Target | Findings | Status |
| --- | --- | --- |
| Alpine 3.23 packages | 0 | |
| npm packages (137) | 0 | |
| docker CLI | 0 | |
| docker compose plugin | 1 high, 3 medium, 1 unknown | The high (CVE-2026-78661, golang.org/x/net) is accepted until 2027-01-03: no compose release ships the fix yet |
| Trivy | 3 medium, 1 unknown | Built into the pinned Trivy (`scripts/trivy.lock`); fixed by a later Trivy release once it passes the 14-day pin rule |

The dogfood gate fails only on fixable critical or high findings, so the mediums don't block a release.
