// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { removeTempDirSync } from "../server/testing/cleanup.ts";

const script = fileURLToPath(new URL("./release-cut.mjs", import.meta.url));
let dir, repo;
const git = (...args) => {
  const run = spawnSync("git", ["-C", repo, "-c", "user.name=ci", "-c", "user.email=ci@example.invalid", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" });
  if (run.status !== 0) throw new Error(run.stderr);
  return run.stdout.trim();
};
const commit = (file, text, subject) => { writeFileSync(join(repo, file), text); git("add", "-A"); git("commit", "-qm", subject); return git("rev-parse", "HEAD"); };
const cut = (...args) => spawnSync(process.execPath, [script, ...args, "--repo", repo], { encoding: "utf8" });
const refs = () => git("for-each-ref", "--format=%(refname) %(objectname)");

let shipped, tip;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "release-cut-"));
  repo = join(dir, "repo");
  spawnSync("git", ["init", "-q", "-b", "dev/1027-next", repo]);
  shipped = commit("package.json", '{"version":"1.0.27"}\n', "shipped");
  git("branch", "fix/1027-empty");
  git("checkout", "-qb", "fix/1027-in"); commit("in.txt", "in\n", "Merged fix");
  git("checkout", "-qb", "fix/1027-picked", shipped); const picked = commit("picked.txt", "picked\n", "Picked fix");
  git("checkout", "-qb", "fix/1027-late", shipped); commit("late.txt", "late\n", "Late fix");
  git("checkout", "-qb", "fix/1028-other", shipped); commit("other.txt", "other\n", "Next train");
  git("checkout", "-q", "dev/1027-next"); git("merge", "-q", "--no-ff", "-m", "merge", "fix/1027-in"); git("cherry-pick", picked);
  tip = git("rev-parse", "HEAD");
  git("branch", "fix/1027-started"); // from the tip, nothing pushed yet
});
afterEach(() => removeTempDirSync(dir));

it("lists what is in and what missed, and changes nothing", () => {
  const before = refs(), out = join(dir, "cut.json");
  const run = cut("1.0.27", "--previous", shipped, "--out", out);
  expect(run.status, run.stderr).toBe(0);
  expect(refs()).toBe(before);
  const plan = JSON.parse(readFileSync(out, "utf8"));
  expect(plan).toMatchObject({ version: "1.0.27", commit: tip, previous: shipped, merged: ["fix/1027-in", "fix/1027-picked"], empty: ["fix/1027-empty", "fix/1027-started"] });
  expect(plan.included.map(entry => entry.subject)).toEqual(["Merged fix", "Picked fix"]);
  expect(plan.missed).toMatchObject([{ branch: "fix/1027-late", commits: [{ subject: "Late fix" }] }]);
  expect(run.stdout).toContain("fix/1027-late");
  expect(run.stdout).not.toContain("1028-other");
});

it("only lists: it knows no switch that makes a tag or a branch", () => {
  const before = refs();
  expect(cut("1.0.27", "--previous", shipped, "--go").status).toBe(2);
  expect(refs()).toBe(before);
});

it("stops where no fix branch is known, instead of saying that nothing missed", () => {
  const bare = join(dir, "bare");
  spawnSync("git", ["clone", "-q", "--single-branch", "-b", "dev/1027-next", repo, bare]);
  const run = spawnSync(process.execPath, [script, "1.0.27", "--previous", shipped, "--tip", "HEAD", "--repo", bare], { encoding: "utf8" });
  expect(run.status, run.stdout).toBe(1);
  expect(run.stdout).toBe("");
  expect(run.stderr).toContain("what missed the cut is not known");
  // One local branch does not hide the remote ones.
  spawnSync("git", ["-C", bare, "fetch", "-q", "origin", "+refs/heads/*:refs/remotes/origin/*"]);
  spawnSync("git", ["-C", bare, "branch", "fix/1027-mine", tip]);
  const mixed = spawnSync(process.execPath, [script, "1.0.27", "--previous", shipped, "--tip", "HEAD", "--repo", bare], { encoding: "utf8" });
  expect(mixed.status, mixed.stderr).toBe(0);
  expect(mixed.stdout).toContain("MISSED: 1 branches");
  expect(mixed.stdout).toContain("origin/fix/1027-late");
});

it("does not take another change of the same binary file, or one that differs only in indentation, for the one on the tip", () => {
  const bytes = last => Buffer.from([0, 1, 2, 0, last]);
  git("checkout", "-qb", "fix/1027-icon", shipped); commit("icon.bin", bytes(1), "Icon"); commit("a.py", "if x:\n    y()\nz()\n", "Script");
  git("checkout", "-q", "dev/1027-next"); commit("icon.bin", bytes(2), "Another icon"); commit("a.py", "if x:\n    y()\n    z()\n", "Another script");
  const out = join(dir, "cut.json");
  expect(cut("1.0.27", "--previous", shipped, "--out", out).status).toBe(0);
  expect(JSON.parse(readFileSync(out, "utf8")).missed.find(entry => entry.branch === "fix/1027-icon")?.commits.map(entry => entry.subject).sort()).toEqual(["Icon", "Script"]);
});

it("refuses a wrong version and a previous release that is not in the history", () => {
  expect(cut("1.0.28", "--previous", shipped, "--tip", tip).stderr).toContain("package.json");
  expect(cut("1.0.27", "--previous", "fix/1027-late").stderr).toContain("not in the history");
  expect(cut("1.0.27").status).toBe(2);
});

it("names a branch whose only change off the tip is how a merge was resolved", () => {
  // The branch is on the tip up to its last merge, and that merge settled a conflict in its own words.
  git("checkout", "-qb", "fix/1027-resolved", shipped); commit("in.txt", "other words\n", "Other words");
  const own = git("rev-parse", "HEAD");
  git("checkout", "-q", "dev/1027-next"); git("merge", "-q", "-X", "ours", "--no-ff", "-m", "merge resolved", own);
  git("checkout", "-q", "fix/1027-resolved"); expect(() => git("merge", "-q", "--no-ff", "fix/1027-in")).toThrow();
  writeFileSync(join(repo, "in.txt"), "both words\n"); git("add", "-A"); git("commit", "-qm", "Merge with both words");
  // A merge that decided nothing stays quiet.
  git("checkout", "-qb", "fix/1027-quiet", "fix/1027-picked"); git("merge", "-q", "--no-ff", "-m", "quiet merge", "fix/1027-in");
  git("checkout", "-q", "dev/1027-next");
  const out = join(dir, "cut.json");
  expect(cut("1.0.27", "--previous", shipped, "--out", out).status).toBe(0);
  const plan = JSON.parse(readFileSync(out, "utf8"));
  expect(plan.missed.find(entry => entry.branch === "fix/1027-resolved")?.commits).toMatchObject([{ subject: "Merge with both words" }]);
  expect(plan.merged).toContain("fix/1027-quiet");
  expect(plan.merged).not.toContain("fix/1027-resolved");
});
