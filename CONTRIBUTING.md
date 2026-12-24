# Contributing

Thanks for helping. Rampart is a Docker management UI that is secure by default, and that applies to its own code and pipeline too. Read [CLAUDE.md](CLAUDE.md) for the architecture and the non-negotiable rules (audit every mutation, Docker is the source of truth, RBAC on every route, never log secrets, a pure policy engine).

Security issues go through [SECURITY.md](SECURITY.md), never a public issue.

## Setup

Node 26 (`nvm use`), pnpm 11.25.0 (`npm i -g pnpm@11.25.0`; Node 26 has no corepack), Docker with the compose plugin.

```sh
pnpm install
pnpm dev
```

The pnpm supply-chain policy in `pnpm-workspace.yaml` applies to everyone: no version younger than 7 days, no git or tarball dependencies, no install scripts except those listed in `allowBuilds`. A security release that must be taken sooner goes in `minimumReleaseAgeExclude` as `name@version`, with a reason.

## Before you open a pull request

```sh
pnpm check-types && pnpm lint && pnpm test && pnpm build
SEMGREP_IMAGE=$(sed -n 's/^ *SEMGREP_IMAGE: //p' .github/workflows/ci.yml)   # the image CI pins
docker run --rm -v "$PWD:/src" -w /src "$SEMGREP_IMAGE" semgrep scan --metrics=off --error --config p/default --config p/typescript --config p/dockerfile --config p/github-actions
scripts/dogfood.sh   # if you changed the Dockerfile, docker/, scripts/, compose.yml or dependencies
```

- **Commits and PR titles** follow [Conventional Commits](https://www.conventionalcommits.org/): `feat(scanner): …`, `fix(api): …`, `ci: …`. Release notes are generated from them; `!` or a `BREAKING CHANGE:` footer marks a breaking change.
- **Tests:** Vitest. Every rule in `packages/policy` has unit tests.
- **New mutating routes** go through the audit middleware and `requirePermission()`; the route-coverage test fails otherwise.
- **UI:** follow the "UI design" section of CLAUDE.md (tokens, never raw hex; severity always with a label).
- **No secrets** in code, tests, fixtures or logs.

CI runs check-types, lint, test, build, the policy dogfood test, semgrep and zizmor (a workflow linter) on every PR. PRs that touch what ships also run the full dogfood gate.

## GitHub Actions

Every third-party action is pinned by full commit SHA with its version as a comment (`uses: actions/checkout@<sha> # v7.0.1`), and every container image by digest. Tags can be moved: Trivy's own action tags were hijacked in March 2026. Workflows start with `permissions: {}`, and each job asks only for what it uses. Renovate proposes updates once they are 7 days old (14 for Trivy).

## Releasing

Maintainers only.

1. Update `CHANGELOG.md` and bump `version` in `apps/api/package.json`, `apps/web/package.json` and `apps/agent/package.json`, plus the versioned links and examples in `README.md`, `DOCKERHUB.md`, `docker/socket-proxy/DOCKERHUB.md` and `docker/agent/DOCKERHUB.md`. For a new minor version, also bump the tags in `compose.yml` and `compose.agent.yml` (the enroll command in its header too), which `dogfood.test.ts` checks.
2. On the release branch, look for lost work, on every machine you've worked on:
   ```sh
   git fetch --prune origin && node scripts/lost-commits.mjs --base HEAD --local
   ```
   It lists commits and stashes that exist only in that clone, and work that was pushed but never merged (after the pull request was merged, or dropped by a force-push). Bring each one back, or add it to `scripts/lost-commits-known.json` with the reason. `lost-commits.yml` runs the same check on the release pull request and every Monday, but it can't see a commit that was never pushed. Then merge to `main` with **Create a merge commit**, never squash or rebase: both rewrite the commits, so they lose their signatures.
3. Tag the merge commit on `main` and push the tag:
   ```sh
   git tag -s v0.8.0 -m "Rampart 0.8.0" && git push origin v0.8.0
   ```
4. `release.yml` checks that the tag matches the package versions and is on `main`. It then builds both images for amd64 and arm64, runs the dogfood gate on the exact bytes it will push, and pushes them to Docker Hub and GHCR (`scripts/publish-images.sh`; it checks both registries serve the same digest). It then signs them with cosign (keyless) in both registries, attaches provenance and SBOM attestations, moves the minor tag in both, updates the Docker Hub descriptions from the `DOCKERHUB.md` files, and creates the GitHub Release.

   Docker Hub images live in the `lo119` namespace (`DOCKERHUB_NAMESPACE` in `release.yml`; GHCR and GitHub stay `abdoul54`/`Abdoul54`). The `publish` job runs in the `release` environment and needs two environment secrets: `DOCKERHUB_USERNAME` (`lo119`, or an account that can push to it) and `DOCKERHUB_TOKEN` (a Docker Hub personal access token with Read & Write scope). It fails before pushing anything if either is missing. If a run stops half-way (one registry pushed, not the other), use "Re-run failed jobs": a tag that already holds the same digest is accepted, any other digest is refused.

### Image tags

| Tag | Moves? |
| --- | --- |
| `0.8.0` | Never: the release as built at the tag |
| `0.8.0-r1`, `-r2`… | Never: weekly rebuilds of the same source with current Alpine packages |
| `0.8` | Yes: the newest of the above for the newest patch. Docs and `compose.yml` use it |
| `latest` | Yes: the same image as `0.8`, for the newest release of all. A patch to an older minor never takes it back. Docs and compose files don't use it: Rampart's own posture rules flag it |

### Weekly rebuilds use the pipeline as it was at the tag

`rebuild.yml` doesn't build anything itself. Every Monday it starts `release.yml` (with `rebuild=true`) **at the latest release tag**. This way every image is built and signed by the same identity, `release.yml@refs/tags/vX.Y.Z`. The consequence:

> **Rebuilds run `release.yml`, `scripts/dogfood.sh`, `scripts/dogfood-allow.json` and the Dockerfiles as they were at the tag, not as they are on `main`.** A change to the release pipeline or the gate (a new action pin, an allow-list entry, a Dockerfile fix) reaches rebuilt images only through a new patch release, for example `v0.8.1`.

A rebuild publishes `X.Y.Z-rN` and moves `X.Y` only if an Alpine package changed and the gate passes. If it fails (often a new fixable CVE, or an expired `dogfood-allow.json` entry), it opens an issue labelled `rebuild-failed`. The fix is a patch release.
