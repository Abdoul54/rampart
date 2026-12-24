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
| 0.8.x | Yes |
| 0.7.x | No: switch the tag to `0.8` (see the [upgrade notes](CHANGELOG.md#upgrading-from-07)) |
| 0.6.x | No: switch the tag to `0.8` (see the upgrade notes [from 0.6](CHANGELOG.md#upgrading-from-06), then [from 0.7](CHANGELOG.md#upgrading-from-07)) |
| 0.5.x | No: switch the tag to `0.8` (see the upgrade notes [from 0.5](CHANGELOG.md#upgrading-from-05), [from 0.6](CHANGELOG.md#upgrading-from-06), then [from 0.7](CHANGELOG.md#upgrading-from-07)) |
| 0.4.x | No: switch the tag to `0.8` (see the upgrade notes [from 0.4](CHANGELOG.md#upgrading-from-04), [from 0.5](CHANGELOG.md#upgrading-from-05), [from 0.6](CHANGELOG.md#upgrading-from-06), then [from 0.7](CHANGELOG.md#upgrading-from-07)) |
| 0.3.x | No: switch the tag to `0.8` (see the upgrade notes [from 0.3](CHANGELOG.md#upgrading-from-03), [from 0.4](CHANGELOG.md#upgrading-from-04), [from 0.5](CHANGELOG.md#upgrading-from-05), [from 0.6](CHANGELOG.md#upgrading-from-06), then [from 0.7](CHANGELOG.md#upgrading-from-07)) |
| 0.2.x | No: switch the tag to `0.8` (see the upgrade notes [from 0.2](CHANGELOG.md#upgrading-from-02), [from 0.3](CHANGELOG.md#upgrading-from-03), [from 0.4](CHANGELOG.md#upgrading-from-04), [from 0.5](CHANGELOG.md#upgrading-from-05), [from 0.6](CHANGELOG.md#upgrading-from-06), then [from 0.7](CHANGELOG.md#upgrading-from-07)) |
| 0.1.x | No: switch the tag to `0.8` (see the upgrade notes [from 0.1](CHANGELOG.md#upgrading-from-01), [from 0.2](CHANGELOG.md#upgrading-from-02), [from 0.3](CHANGELOG.md#upgrading-from-03), [from 0.4](CHANGELOG.md#upgrading-from-04), [from 0.5](CHANGELOG.md#upgrading-from-05), [from 0.6](CHANGELOG.md#upgrading-from-06), then [from 0.7](CHANGELOG.md#upgrading-from-07)) |

Images: the floating minor tag (`docker.io/lo119/rampart:0.8`, which `compose.yml` uses, or the same tag on the GHCR mirror) follows patch releases and the weekly rebuilds that pick up Alpine fixes. `latest` gets them too, but it also moves on to each new minor. An immutable tag (`0.8.0`, `0.8.0-r1`) never changes, so it won't get those fixes.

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
- the published images, `docker.io/lo119/rampart`, `docker.io/lo119/rampart-socket-proxy` and `docker.io/lo119/rampart-agent` on Docker Hub and their GHCR mirrors (`ghcr.io/abdoul54/…`), including a tag or digest that differs between the two registries, and the recommended `compose.yml` and `compose.agent.yml` (for example, a way out of the read-only, non-root, no-capabilities setup, or past the socket proxy's allow-list);
- the agent and its tunnel: enrollment, the mutual key checks, TLS pinning, revocation, and anything that gets past its allow-list or its read-only mode;
- the posture engine and scanner when they report something insecure as safe;
- the release pipeline: image signing, attestations, GitHub Actions workflows, pinned dependencies.

Out of scope:

- vulnerabilities in the Docker host, Docker Engine, or containers Rampart manages but didn't create;
- a CVE in a dependency or base image with no demonstrated impact on Rampart (report it upstream; our dogfood gate and weekly rebuilds pick up fixes). Repository alerts often name tooling that never ships: see [Dependency alerts vs image scan results](docs/security/dependency-alerts.md);
- deployments that mount the raw Docker socket into Rampart, disable the socket proxy, or set `TRUST_PROXY=true` without a trusted reverse proxy;
- attacks that need an admin account, or physical or root access to the host;
- denial of service by volume, and missing rate limits other than on sign-in;
- reports from automated scanners without a proof of impact.

## What an agent gives Rampart

An agent in **full mode** (the default) gives Rampart root-equivalent control of the host it runs on. Through it, Rampart can start a privileged container with the host's filesystem mounted, and so can anyone who controls Rampart: its admins and operators, or an attacker who takes over Rampart or an admin account. Treat every full-mode host as only as safe as Rampart itself.

Where Rampart only needs to watch a host (inventory, logs, stats, posture, image scans), run its agent in **read-only mode** (`RAMPART_AGENT_MODE=read-only`). The agent enforces that mode itself, with its own allow-list: it refuses every request that would change the host, even one Rampart sends, and logs the refusal on the host. A compromised Rampart can then read that host's container details and logs, but can't change anything on it.

Either way, the agent never relays secrets, configs, swarm, plugins, builds or registry logins, and it logs every change it relays, so the host's owner can audit Rampart independently.

Rampart's interface disables what a read-only agent would refuse, but that is only a convenience: the mode it shows is the agent's own report, and the agent's allow-list is what enforces it.

### The agent's threat model

What each party can do, and what stops them:

| Who | Can | Can't |
| --- | --- | --- |
| Someone who sees the network between the agent and Rampart | See that they talk, and how much | Read or change the traffic, or pass for either side: TLS with Rampart's key pinned, and on every connection each side signs the other's fresh challenge with its own key |
| Someone with an unused enrollment token | Enroll one agent, once, within the hour, as the environment it was made for | Use it again, or after a new token was made; it never appears in Rampart's database (only its SHA-256) or in the agent's configuration |
| Someone with a copy of the agent's key (`/data/agent-key` on its host) | Connect as that agent until it's revoked. A connection from an address the agent hasn't used is audited and notified (`agent.new_address`) | Reach any other environment, or send requests to Rampart: in the tunnel Rampart asks and the agent answers, never the other way |
| A compromised agent host | Show Rampart false containers, logs and images for that environment (Rampart treats them as untrusted input: an exported image is read only by Trivy, from a temporary folder), or hold its requests open | Get past the tunnel's caps on streams, message size and request rate, or send an export much past `SCAN_AGENT_MAX_MB`: Rampart stops reading it |
| A compromised Rampart (or its admin) | In full mode, control every agent's host as root; in read-only mode, read its containers' details and logs | In read-only mode, change anything on the host; in either mode, read secrets, configs or registry logins through the agent |
| Someone with Rampart's identity key and TLS key | Pass for Rampart to agents | Nothing once you rotate the identity (`rotate-identity`) and replace the certificate: every agent then refuses the old keys |

Revoking an agent closes its tunnel at once, and Rampart refuses its key from then on. Enrolling it again takes a new token, and the agent makes a new key.

## Verifying what you run

Every image is signed and has provenance and SBOM attestations. See [Verify the image](README.md#verify-the-image).
