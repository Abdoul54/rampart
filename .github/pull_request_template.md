<!-- Title: a conventional commit, e.g. "feat(scanner): …" or "fix(api): …" (release notes are built from it). -->

## What and why

<!-- What changes, and why. Link the issue: "Closes #123". -->

## How it was tested

<!-- Commands run, screenshots for UI changes. -->

## Checklist

- [ ] Tests added or updated (`pnpm test`); every new policy rule has unit tests
- [ ] `pnpm check-types`, `pnpm lint` and `pnpm build` pass
- [ ] semgrep passes with the CI rulesets (see CONTRIBUTING.md); no new `nosemgrep` without a reason
- [ ] No secrets, tokens or real credentials in code, tests, fixtures, logs or screenshots
- [ ] New mutating routes are audited and permission-checked (`requirePermission()`)
- [ ] API responses and logs redact secret-looking values
- [ ] If it touches the Dockerfile, `docker/`, `scripts/`, `compose.yml` or dependencies: `scripts/dogfood.sh` passes
- [ ] If it changes a workflow: actions pinned by full SHA with a version comment, least-privilege `permissions`
- [ ] User-facing change noted in `CHANGELOG.md` (Unreleased)
