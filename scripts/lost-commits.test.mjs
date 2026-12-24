// node --test scripts/lost-commits.test.mjs (lost-commits.yml runs it before the check itself).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { lostCommits } from "./lost-commits.mjs";

let dir, work, clock;
const git = (...args) => execFileSync("git", args, { cwd: work, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, ...clock } }).trim();
/** Commits one minute apart: the author date is what tells them apart. */
let minute = 0;
const commit = (file, text, subject) => {
  const at = new Date(Date.UTC(2026, 0, 1, 0, ++minute)).toISOString();
  clock = { GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at };
  appendFileSync(join(work, file), `${text}\n`);
  git("add", "-A");
  git("commit", "-qm", subject);
  return git("rev-parse", "HEAD");
};
const push = (branch, ...flags) => git("push", "-q", ...flags, "origin", branch);
const merge = (branch) => {
  git("checkout", "-q", "main");
  git("merge", "-q", "--no-ff", "-m", `Merge ${branch}`, branch);
  push("main");
};
const check = (options = {}) => lostCommits({ cwd: work, base: "origin/main", merged: [], open: [], activity: [], known: [], ...options });
const subjects = (result) => result.lost.map((c) => c.subject);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lost-commits-"));
  work = join(dir, "work");
  clock = {};
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", join(dir, "origin.git")]);
  execFileSync("git", ["init", "-q", "-b", "main", work]);
  for (const [k, v] of [["user.name", "Test"], ["user.email", "test@example.test"], ["commit.gpgsign", "false"]]) git("config", k, v);
  git("remote", "add", "origin", join(dir, "origin.git"));
  commit("README.md", "the first line of the project", "first");
  push("main");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("work pushed to a branch after its pull request was merged", () => {
  git("checkout", "-qb", "feat/a");
  const head = commit("a.txt", "the feature that was reviewed", "feat: reviewed");
  push("feat/a");
  merge("feat/a");
  const merged = [{ number: 12, headRefName: "feat/a", headRefOid: head }];
  assert.deepEqual(subjects(check({ merged })), []);

  git("checkout", "-q", "feat/a");
  const late = commit("a.txt", "a fix nobody opened a pull request for", "fix: too late");
  push("feat/a");
  const { lost } = check({ merged });
  assert.equal(lost.length, 1);
  assert.equal(lost[0].commit, late);
  assert.match(lost[0].where, /feat\/a after .*#12/);
  assert.equal(lost[0].missing, 1);

  // The branch has a new pull request: someone is looking at it.
  assert.deepEqual(subjects(check({ merged, open: [{ headRefName: "feat/a" }] })), []);
});

test("work that did arrive, by another way, isn't lost", () => {
  git("checkout", "-qb", "feat/b");
  const head = commit("b.txt", "reviewed words here", "feat: b");
  push("feat/b");
  merge("feat/b");
  git("checkout", "-q", "feat/b");
  const picked = commit("b2.txt", "cherry-picked, then edited on main", "fix: picked");
  commit("b3.txt", "typed again by hand over there", "fix: redone");
  push("feat/b");
  const merged = [{ number: 1, headRefName: "feat/b", headRefOid: head }];
  assert.deepEqual(subjects(check({ merged })).sort(), ["fix: picked", "fix: redone"]);

  git("checkout", "-q", "main");
  git("cherry-pick", picked); // keeps the author date
  writeFileSync(join(work, "b2.txt"), "not the same words any more\n");
  git("commit", "-qam", "reword");
  commit("elsewhere.txt", "typed again by hand over there", "feat: same lines, another commit");
  push("main");
  assert.deepEqual(subjects(check({ merged })), []);
});

test("work a force-push dropped, but not what it only rewrote, even before the branch is merged", () => {
  git("checkout", "-qb", "feat/c");
  commit("c.txt", "kept and amended later", "feat: kept");
  const before = commit("c2.txt", "dropped by the rebase, unnoticed", "feat: dropped");
  push("feat/c");
  git("reset", "-q", "--hard", "HEAD~1");
  appendFileSync(join(work, "c.txt"), "one more line\n");
  git("commit", "-qa", "--amend", "--no-edit");
  push("feat/c", "--force");
  const { lost } = check({ activity: [{ kind: "force_push", branch: "feat/c", before }] });
  assert.deepEqual(lost.map((c) => c.subject), ["feat: dropped"]);
  assert.match(lost[0].where, /force-push.*feat\/c/);
});

test("every entry of the activity is checked, also those that must be fetched first or are gone", () => {
  const activity = [];
  for (const name of ["one", "two", "three"]) {
    git("checkout", "-qB", name, "main");
    activity.push({ kind: "branch_deletion", branch: name, before: commit(`${name}.txt`, `the lost words of ${name}`, `feat: ${name}`) });
    push(name);
    push(`:${name}`);
  }
  git("checkout", "-q", "main");
  // A fresh clone, as in CI: it has none of them.
  execFileSync("git", ["-C", join(dir, "origin.git"), "config", "uploadpack.allowAnySHA1InWant", "true"]);
  execFileSync("git", ["clone", "-q", `file://${join(dir, "origin.git")}`, join(dir, "fresh")], { stdio: "ignore" });
  const gone = { kind: "force_push", branch: "old", before: "1".repeat(40) };
  const result = check({ cwd: join(dir, "fresh"), activity: [gone, ...activity] });
  assert.deepEqual(subjects(result).sort(), ["feat: one", "feat: three", "feat: two"]);
  assert.deepEqual(result.unavailable, ["1".repeat(40)]);
  assert.equal(result.checked, 4);
});

test("bots redo their own branches, and what was looked at already stays quiet", () => {
  git("checkout", "-qb", "renovate/x");
  const bot = commit("lock.txt", "a version that was superseded", "chore: bump x");
  git("checkout", "-qB", "feat/d", "main");
  const ours = commit("d.txt", "we decided against this one", "feat: dropped on purpose");
  const activity = [
    { kind: "branch_deletion", branch: "renovate/x", before: bot },
    { kind: "branch_deletion", branch: "feat/d", before: ours },
  ];
  assert.deepEqual(subjects(check({ activity })), ["feat: dropped on purpose"]);
  const result = check({ activity, known: [{ commit: ours.slice(0, 12), reason: "not wanted" }] });
  assert.deepEqual(subjects(result), []);
  assert.equal(result.known, 1);
});

test("only on request: commits and stashes that exist in this clone alone", () => {
  git("checkout", "-qb", "feat/e");
  commit("e.txt", "reported as done, never pushed", "feat: only here");
  writeFileSync(join(work, "README.md"), "half-finished work in a stash\n");
  git("stash", "-q");
  assert.deepEqual(subjects(check()), []);
  const { lost } = check({ local: true });
  assert.equal(lost.length, 2);
  assert.ok(lost.some((c) => c.subject === "feat: only here" && /this clone/.test(c.where)));
  assert.ok(lost.some((c) => /stash/.test(c.where)));
  // On a release branch that isn't pushed yet (--base HEAD), its own commits aren't lost.
  assert.deepEqual(check({ local: true, base: "HEAD" }).lost.map((c) => /stash/.test(c.where)), [true]);
  push("feat/e");
  assert.equal(check({ local: true }).lost.length, 1); // pushed: the stash is left
});
