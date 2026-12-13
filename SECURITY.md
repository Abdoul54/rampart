# Security policy

Rampart manages Docker hosts, so a vulnerability in it can mean control of those hosts. Thank you for reporting one privately.

## Reporting a vulnerability

Use GitHub's private vulnerability reporting: **[Report a vulnerability](https://github.com/Abdoul54/rampart/security/advisories/new)** (the repository's Security tab, then "Report a vulnerability").

Please don't open a public issue, pull request or discussion for a vulnerability. Include what you can of:

- the affected version or image digest (`docker inspect --format '{{index .RepoDigests 0}}' <container>`);
- the steps to reproduce it, and the deployment (the recommended `compose.yml` or something else);
- the impact as you understand it, and any proof of concept.

You'll get updates in the advisory. Once a fix is released we publish the advisory, request a CVE when one applies, and credit you unless you'd rather not be named.

## Supported versions

Only the newest minor release gets security fixes. While Rampart is in 0.x, a fix ships as a new patch release of that minor.

| Version | Supported |
| --- | --- |
| 0.6.x | Yes |
| 0.5.x | No: switch the tag to `0.6` (see the [upgrade notes](CHANGELOG.md#upgrading-from-05)) |
| 0.4.x | No: switch the tag to `0.6` (see the upgrade notes [from 0.4](CHANGELOG.md#upgrading-from-04), then [from 0.5](CHANGELOG.md#upgrading-from-05)) |
| 0.3.x | No: switch the tag to `0.6` (see the upgrade notes [from 0.3](CHANGELOG.md#upgrading-from-03), [from 0.4](CHANGELOG.md#upgrading-from-04), then [from 0.5](CHANGELOG.md#upgrading-from-05)) |
| 0.2.x | No: switch the tag to `0.6` (see the upgrade notes [from 0.2](CHANGELOG.md#upgrading-from-02), [from 0.3](CHANGELOG.md#upgrading-from-03), [from 0.4](CHANGELOG.md#upgrading-from-04), then [from 0.5](CHANGELOG.md#upgrading-from-05)) |
| 0.1.x | No: switch the tag to `0.6` (see the upgrade notes [from 0.1](CHANGELOG.md#upgrading-from-01), [from 0.2](CHANGELOG.md#upgrading-from-02), [from 0.3](CHANGELOG.md#upgrading-from-03), [from 0.4](CHANGELOG.md#upgrading-from-04), then [from 0.5](CHANGELOG.md#upgrading-from-05)) |

Images: the floating minor tag (`docker.io/lo119/rampart:0.6`, which `compose.yml` uses, or the same tag on the GHCR mirror) follows patch releases and the weekly rebuilds that pick up Alpine fixes. An immutable tag (`0.6.0`, `0.6.0-r1`) never changes, so it won't get those fixes.

## Response times

This is a small project maintained in spare time. These are targets, not guarantees:

| Step | Target |
| --- | --- |
| Acknowledge the report | 3 working days |
| Triage (confirmed or not, severity) | 7 days |
| Fix released (critical or high) | 30 days |
| Fix released (medium or low) | next planned release, or 90 days |

If you hear nothing after 7 days, comment on the advisory again.

## Scope

In scope:

- the Rampart API and web UI (authentication, sessions, 2FA, RBAC, audit log integrity, secret redaction, WebSockets, the terminal);
- the published images, `docker.io/lo119/rampart` and `docker.io/lo119/rampart-socket-proxy` on Docker Hub and their GHCR mirrors (`ghcr.io/abdoul54/…`), including a tag or digest that differs between the two registries, and the recommended `compose.yml` (for example, a way out of the read-only, non-root, no-capabilities setup, or past the socket proxy's allow-list);
- the posture engine and scanner when they report something insecure as safe;
- the release pipeline: image signing, attestations, GitHub Actions workflows, pinned dependencies.

Out of scope:

- vulnerabilities in the Docker host, Docker Engine, or containers Rampart manages but didn't create;
- a CVE in a dependency or base image with no demonstrated impact on Rampart (report it upstream; our dogfood gate and weekly rebuilds pick up fixes). Repository alerts often name tooling that never ships: see [Dependency alerts vs image scan results](docs/security/dependency-alerts.md);
- deployments that mount the raw Docker socket into Rampart, disable the socket proxy, or set `TRUST_PROXY=true` without a trusted reverse proxy;
- attacks that need an admin account, or physical or root access to the host;
- denial of service by volume, and missing rate limits other than on sign-in;
- reports from automated scanners without a proof of impact.

## Verifying what you run

Every image is signed and has provenance and SBOM attestations. See [Verify the image](README.md#verify-the-image).
