// Release notes for a vX.Y.Z tag: conventional commits since the previous release
// tag, grouped, then the published images and how to verify them. Used by
// release.yml (github-release job); no dependencies, git only (no shell).
//
//   TAG=v0.1.3 REGISTRIES="docker.io/lo119 ghcr.io/abdoul54" RAMPART_DIGEST=sha256:… PROXY_DIGEST=sha256:… AGENT_DIGEST=sha256:… \
//   GITHUB_REPOSITORY=Abdoul54/rampart node scripts/release-notes.mjs
//
// TO=<ref> reads commits up to another ref (e.g. HEAD before the tag exists).
// SINCE=<tag> starts from that tag instead of the previous one (release.yml passes
// the previous published GitHub Release, so a tag that was never released, like
// v0.1.1, doesn't hide its commits).
import { execFileSync } from "node:child_process";

const env = process.env;
const tag = env.TAG;
if (!tag || !/^v\d+\.\d+\.\d+$/.test(tag)) {
  console.error("TAG=vX.Y.Z is required");
  process.exit(2);
}
const version = tag.slice(1);
const minor = version.split(".").slice(0, 2).join(".");
const repo = env.GITHUB_REPOSITORY ?? "Abdoul54/rampart";
const server = env.GITHUB_SERVER_URL ?? "https://github.com";
// The first registry is the primary address; the others are mirrors with identical digests.
const registries = (env.REGISTRIES ?? `docker.io/lo119 ghcr.io/${repo.split("/")[0].toLowerCase()}`).split(/\s+/).filter(Boolean);
const [primary, ...mirrors] = registries;
const digests = {
  rampart: env.RAMPART_DIGEST || "sha256:<digest>",
  "rampart-socket-proxy": env.PROXY_DIGEST || "sha256:<digest>",
  "rampart-agent": env.AGENT_DIGEST || "sha256:<digest>",
};
const to = env.TO ?? tag;

const git = (...args) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
let from = env.SINCE || null;
if (!from) try {
  from = git("describe", "--tags", "--abbrev=0", "--match", "v[0-9]*.[0-9]*.[0-9]*", `${to}^`);
} catch {
  // First release: every commit.
}

const SEP = "\x1f";
const END = "\x1e";
const log = git("log", "--no-merges", `--format=%H${SEP}%s${SEP}%b${END}`, from ? `${from}..${to}` : to);
const commits = log
  .split(END)
  .map((c) => c.trim())
  .filter(Boolean)
  .map((c) => {
    const [sha, subject, body = ""] = c.split(SEP);
    const m = /^(?<type>[a-z]+)(?:\((?<scope>[^)]+)\))?(?<bang>!)?: (?<text>.+)$/.exec(subject);
    if (!m?.groups) return { sha, type: "other", scope: null, text: subject, breaking: false };
    const { type, scope = null, bang, text } = m.groups;
    return { sha, type, scope, text, breaking: Boolean(bang) || /^BREAKING[ -]CHANGE:/m.test(body) };
  });

const GROUPS = [
  ["Breaking changes", (c) => c.breaking],
  ["Security", (c) => c.type === "security" || c.scope === "security"],
  ["Features", (c) => c.type === "feat"],
  ["Fixes", (c) => c.type === "fix"],
  ["Performance", (c) => c.type === "perf"],
  ["Other changes", () => true],
];
const line = (c) => `- ${c.scope ? `**${c.scope}:** ` : ""}${c.text} ([${c.sha.slice(0, 7)}](${server}/${repo}/commit/${c.sha}))`;

const out = [];
out.push(`Rampart ${version}. See [CHANGELOG.md](${server}/${repo}/blob/${tag}/CHANGELOG.md) and the [upgrade notes](${server}/${repo}/blob/${tag}/README.md#upgrade): back up before upgrading.`, "");
const used = new Set();
for (const [title, match] of GROUPS) {
  const list = commits.filter((c) => !used.has(c.sha) && match(c));
  if (!list.length) continue;
  list.forEach((c) => used.add(c.sha));
  out.push(`## ${title}`, "", ...list.map(line), "");
}
if (from) out.push(`**Full diff:** ${server}/${repo}/compare/${from}...${tag}`, "");

const identity = `${server}/${repo}/.github/workflows/release.yml@refs/tags/${tag}`;
out.push(
  "## Images",
  "",
  "Every image is `linux/amd64` and `linux/arm64`, and passed the dogfood gate (`scripts/dogfood.sh`) before it was pushed.",
  `They are published to ${registries.map((r) => `\`${r}\``).join(" and ")} with the same digests${mirrors.length ? ` (\`${primary}\` is the primary address, ${mirrors.map((r) => `\`${r}\``).join(", ")} an identical mirror)` : ""}.`,
  "",
  "| Image | Digest |",
  "| --- | --- |",
  ...Object.entries(digests).flatMap(([name, d]) => registries.map((r) => `| \`${r}/${name}:${version}\` | \`${d}\` |`)),
  "",
  `\`:${version}\` never moves. \`:${minor}\` (what \`compose.yml\` and \`compose.agent.yml\` use) follows the newest patch and the weekly rebuilds (\`:${version}-r1\`, \`-r2\`…), which pick up Alpine fixes from the same source and are signed by the same workflow. \`:latest\` is the newest release of all, across minors: Rampart's own posture flags it, so deploy \`:${minor}\`.`,
  "",
  "## Verify this image",
  "",
  "Signed keylessly with cosign (Sigstore, GitHub OIDC) by this repository's release workflow at this tag, in every registry. With cosign v3:",
  "",
  "```sh",
  ...registries.flatMap((r) =>
    Object.entries(digests).flatMap(([name, d]) => [
      `cosign verify ${r}/${name}@${d} \\`,
      `  --certificate-identity ${identity} \\`,
      "  --certificate-oidc-issuer https://token.actions.githubusercontent.com",
    ]),
  ),
  "```",
  "",
  "Build provenance (SLSA, on each image index) and SBOMs (SPDX, on each platform image) are GitHub attestations, keyed by digest, so they cover every registry:",
  "",
  "```sh",
  `gh attestation verify oci://${primary}/rampart@${digests.rampart} \\`,
  `  --repo ${repo} --signer-workflow ${repo}/.github/workflows/release.yml --source-ref refs/tags/${tag}`,
  `docker buildx imagetools inspect ${primary}/rampart:${version}   # platform digests`,
  `gh attestation verify oci://${primary}/rampart@<platform digest> --repo ${repo} \\`,
  "  --predicate-type https://spdx.dev/Document/v2.3",
  "```",
  "",
);
process.stdout.write(out.join("\n"));
