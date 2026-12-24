#!/usr/bin/env node
/**
 * Finds work that never reached main and that nobody is looking at any more:
 *
 *   - commits pushed to a branch after its pull request was merged, with no new one;
 *   - commits a force-push or a deleted branch left behind on GitHub;
 *   - with --local, commits and stashes that exist only in this clone. A commit
 *     that was never pushed can only be found on the machine that has it.
 *
 * It compares work, not hashes. A commit has arrived when main has one with the
 * same author date (a rebase, an amend or a cherry-pick keeps it) or has every
 * line it added. It doesn't notice a part lost inside a commit that was amended.
 *
 *   node scripts/lost-commits.mjs [--base <ref>] [--local]
 *
 * --base is what counts as main: origin/main, or HEAD on a release pull request
 * (it may bring the work back). Needs the whole history and the gh CLI. Exits 1
 * when something is lost. After looking at a commit that isn't wanted, add it to
 * lost-commits-known.json with the reason.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

/** Bots rebuild their own branches all the time. */
const BOTS = /^(renovate|dependabot)\//;
const MAX_BUFFER = 512 * 1024 * 1024;

const normal = (line) => line.trim().replace(/\s+/g, " ");
/** A brace or a bare keyword is everywhere: it says nothing about the work. */
const telling = (line) => line.replace(/[^\p{L}\p{N}]/gu, "").length >= 4;

/**
 * @param {{ cwd: string, base: string, local?: boolean,
 *   merged: { number: number, headRefName: string, headRefOid: string }[], open: { headRefName: string }[],
 *   activity: { kind: string, branch: string, before: string }[], known: { commit: string, reason: string }[] }} options
 */
export function lostCommits({ cwd, base, local = false, merged, open, activity, known }) {
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: MAX_BUFFER, stdio: ["ignore", "pipe", "pipe"] });
  const tryGit = (...args) => {
    try {
      return git(...args);
    } catch {
      return null;
    }
  };
  const list = (text) => (text ?? "").split("\n").filter(Boolean);

  const tips = new Map(list(git("ls-remote", "--heads", "origin")).map((l) => l.split("\t")).map(([sha, ref]) => [ref.replace("refs/heads/", ""), sha]));
  const has = (sha) => tryGit("cat-file", "-e", `${sha}^{commit}`) !== null || (tryGit("fetch", "-q", "--no-tags", "origin", sha) !== null && tryGit("cat-file", "-e", `${sha}^{commit}`) !== null);

  const authored = new Map();
  const authorsIn = (ref) => {
    if (!authored.has(ref)) authored.set(ref, new Set(list(git("log", "--format=%at %ae", ref))));
    return authored.get(ref);
  };
  const contents = new Map();
  const linesIn = (ref) => {
    if (!contents.has(ref)) contents.set(ref, new Set(list(git("grep", "-hI", "", ref, "--", ".", ":!pnpm-lock.yaml")).map(normal)));
    return contents.get(ref);
  };
  const missingLines = (diff, refs) => {
    const added = [...new Set(list(diff).filter((l) => l.startsWith("+") && !l.startsWith("+++ ")).map((l) => normal(l.slice(1))))].filter(telling);
    return { added: added.length, missing: added.filter((l) => !refs.some((ref) => linesIn(ref).has(l))).length };
  };

  const lost = new Map();
  const unavailable = [];
  let checked = 0;
  let quiet = 0;
  const add = (entry) => {
    if (lost.has(entry.commit)) return;
    if (known.some((k) => entry.commit.startsWith(k.commit))) quiet++;
    else lost.set(entry.commit, entry);
  };
  const describe = (sha) => {
    const [date, subject] = git("log", "-1", "--format=%as%x00%s", sha).trim().split("\0");
    return { commit: sha, date, subject };
  };

  /** Every commit up to `tip` whose work isn't in any of `refs`. */
  const compare = (where, tip, refs) => {
    checked++;
    if (!has(tip)) {
      unavailable.push(tip);
      return;
    }
    for (const line of list(git("log", "--no-merges", "--format=%H %at %ae", tip, ...refs.map((r) => `^${r}`)))) {
      const sha = line.slice(0, line.indexOf(" "));
      if (refs.some((ref) => authorsIn(ref).has(line.slice(sha.length + 1)))) continue;
      const lines = missingLines(git("show", "--format=", "--unified=0", "--no-renames", sha, "--", ".", ":!pnpm-lock.yaml"), refs);
      if (lines.missing > 0) add({ where, ...describe(sha), ...lines });
    }
  };

  for (const pr of merged) {
    const tip = tips.get(pr.headRefName);
    if (!tip || tip === pr.headRefOid || open.some((o) => o.headRefName === pr.headRefName)) continue;
    compare(`pushed to ${pr.headRefName} after its pull request #${pr.number} was merged`, tip, [base]);
  }
  for (const { kind, branch, before } of activity) {
    if (BOTS.test(branch)) continue;
    // A branch still being worked on: what it has now isn't lost.
    const now = tips.get(branch);
    const refs = now && has(now) ? [base, now] : [base];
    compare(kind === "force_push" ? `dropped by a force-push on ${branch}` : `left on ${branch} when it was deleted`, before, refs);
  }
  if (local) {
    checked++;
    const pushed = new Set(list(git("log", "--remotes=origin", "--format=%at %ae")));
    for (const line of list(git("log", "--branches", "--no-merges", "--format=%H %at %ae", "--not", "--remotes=origin", base))) {
      const sha = line.slice(0, line.indexOf(" "));
      if (!pushed.has(line.slice(sha.length + 1))) add({ where: "only in this clone, never pushed", ...describe(sha), ...missingLines(git("show", "--format=", "--unified=0", sha), [base]) });
    }
    for (const line of list(git("stash", "list", "--format=%H %gd"))) {
      const [sha, name] = line.split(" ");
      const lines = missingLines(git("diff", "--unified=0", `${sha}^1`, sha), [base]);
      if (lines.missing > 0) add({ where: `only in this clone, in ${name}`, ...describe(sha), ...lines });
    }
  }
  return { lost: [...lost.values()], unavailable, checked, known: quiet };
}

function main() {
  const { values } = parseArgs({ options: { base: { type: "string", default: "origin/main" }, local: { type: "boolean", default: false } } });
  const gh = (...args) => execFileSync("gh", args, { encoding: "utf8", maxBuffer: MAX_BUFFER, stdio: ["ignore", "pipe", "inherit"] });
  const json = (text) => text.split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const known = JSON.parse(readFileSync(new URL("./lost-commits-known.json", import.meta.url), "utf8")).known;

  const result = lostCommits({
    cwd: process.cwd(),
    base: values.base,
    local: values.local,
    merged: json(gh("pr", "list", "--state", "merged", "--limit", "1000", "--json", "number,headRefName,headRefOid", "--jq", ".[]")),
    open: json(gh("pr", "list", "--state", "open", "--limit", "1000", "--json", "headRefName", "--jq", ".[]")),
    activity: json(
      gh("api", "--paginate", "repos/{owner}/{repo}/activity?per_page=100", "--jq", '.[] | select(.activity_type == "force_push" or .activity_type == "branch_deletion") | {kind: .activity_type, branch: (.ref | sub("^refs/heads/"; "")), before}'),
    ),
    known,
  });

  for (const c of result.lost) console.log(`- ${c.commit.slice(0, 7)} (${c.date}) ${c.subject}\n  ${c.where}; ${c.missing} of the ${c.added} lines it added aren't in ${values.base}`);
  for (const sha of result.unavailable) console.log(`- ${sha.slice(0, 7)}: GitHub no longer has it, so it can't be compared`);
  console.log(`${result.lost.length ? `\n${result.lost.length} lost` : "Nothing lost"} (${result.checked} branch changes compared with ${values.base}${result.known ? `, ${result.known} known` : ""}${values.local ? "" : "; this clone wasn't checked, see --local"}).`);
  if (result.lost.length) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
