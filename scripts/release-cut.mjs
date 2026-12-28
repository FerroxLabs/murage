#!/usr/bin/env node
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The checklist for a cut: what the tip holds since the last release, and which fixes missed it. It changes no ref and no
// repository; the tag and the release branch are made by a person.
//
//   node scripts/release-cut.mjs <version> --previous <commit or tag> [--tip dev/1027-next] [--repo <git dir>] [--out <cut.json>]
//
// Missed = every fix/<train>-* and wip/<train>-* branch (train 1.0.27 = 1027) with a commit whose change is not on the tip.
// A commit that was rebased or picked counts as in. A merge that settled a conflict in its own words is such a commit too. A branch whose tip is
// on the main line of the tip shows no change of its own (nothing pushed, or merged without a merge commit): it is listed as empty, not as in.
// Run it in the repository the fixes are pushed to. A copy without any such branch stops it. Branches
// that a copy holds as remote ones are listed too, under their remote name.
// --out writes the facts for scripts/release-yes-page.mjs.
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const USAGE = "usage: node scripts/release-cut.mjs <version> --previous <commit or tag> [--tip <ref>] [--repo <git dir>] [--out <file>]";

export function gitIn(repo) {
  return (args, { input, allow = [] } = {}) => {
    const { status, stdout, stderr, error } = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", input, maxBuffer: 1 << 30 });
    if (error || (status !== 0 && !allow.includes(status))) throw new Error(`git ${args[0]}: ${String(error?.message ?? stderr).trim().split("\n")[0] || `exit ${status}`}`);
    return stdout.trimEnd();
  };
}
function patchIds(git, shas) {
  if (!shas.length) return new Map();
  const patches = git(["diff-tree", "--stdin", "--root", "-p", "--no-ext-diff"], { input: `${shas.join("\n")}\n` });
  return new Map(lines(git(["patch-id", "--verbatim"], { input: `${patches}\n` })).map(line => { const [id, sha] = line.split(" "); return [sha, id]; }));
}
const lines = text => text ? text.split("\n") : [];

export function planCut({ version, previous, tip, repo }) {
  if (!/^\d+\.\d+\.\d+$/.test(version ?? "")) throw new Error("the version must be x.y.z");
  const git = gitIn(repo), train = version.replaceAll(".", "");
  const commit = git(["rev-parse", "--verify", `${tip ?? `dev/${train}-next`}^{commit}`]);
  const before = git(["rev-parse", "--verify", `${previous}^{commit}`]);
  const packaged = JSON.parse(git(["show", `${commit}:package.json`])).version;
  if (packaged !== version) throw new Error(`package.json at ${commit.slice(0, 12)} says ${packaged}, not ${version}`);
  if (git(["merge-base", before, commit], { allow: [1] }) !== before) throw new Error(`the previous release ${before.slice(0, 12)} is not in the history of ${commit.slice(0, 12)}`);
  const included = lines(git(["log", "--reverse", "--no-merges", "--format=%H%x09%s", `${before}..${commit}`]))
    .map(line => { const [sha, ...subject] = line.split("\t"); return { sha, subject: subject.join("\t") }; });
  const patterns = ["heads", "remotes/*"].flatMap(where => ["fix", "wip"].map(kind => `refs/${where}/${kind}/${train}-*`)), format = "--format=%(refname:short)%09%(objectname)";
  const list = (...only) => lines(git(["for-each-ref", format, ...only, ...patterns])).map(line => line.split("\t"));
  if (!list().length) throw new Error(`no fix/${train}-* or wip/${train}-* branch here, so what missed the cut is not known; use --repo with the repository the fixes are pushed to`);
  const line = new Set(lines(git(["rev-list", "--first-parent", commit]))), old = new Set(list(`--merged=${before}`).map(([branch]) => branch));
  const empty = [], merged = [], missed = [];
  for (const [branch, sha] of list(`--merged=${commit}`)) (old.has(branch) || line.has(sha) ? empty : merged).push(branch);
  // One patch id per commit, all branches in one pass: a rebased or picked commit has the id of its copy on the tip.
  const branches = list(`--no-merged=${commit}`).map(([branch, sha]) => ({ branch, sha, own: lines(git(["log", "--no-merges", "--format=%H%x09%s", sha, `^${commit}`])).map(line => line.split("\t")) }));
  const ids = patchIds(git, [...new Set([...included.map(entry => entry.sha), ...branches.flatMap(({ own }) => own.map(([sha]) => sha))])]);
  const there = new Set(included.map(entry => ids.get(entry.sha)).filter(Boolean));
  /** Merges off the tip that hold words of their own, beyond what git makes of their two sides. */
  const seen = new Map(); // branches share merges: each is looked at once
  const hasOwnWords = merge => { if (!seen.has(merge)) seen.set(merge, git(["show", "--remerge-diff", "--no-ext-diff", "--format=", merge]) !== ""); return seen.get(merge); };
  const resolved = sha => lines(git(["log", "--min-parents=2", "--format=%H%x09%s", sha, `^${commit}`])).map(line => line.split("\t")).filter(([merge]) => hasOwnWords(merge));
  for (const { branch, sha, own } of branches) {
    const commits = [...own.filter(([own]) => !there.has(ids.get(own))), ...resolved(sha)].map(([sha, ...subject]) => ({ sha, subject: subject.join("\t") }));
    if (commits.length) missed.push({ branch, sha, commits }); else merged.push(branch);
  }
  merged.sort();
  return { version, commit, previous: before, at: new Date().toISOString(), included, merged, missed, empty };
}

export function printCut(plan) {
  return [
    `CUT ${plan.version} ${plan.commit}`,
    `previous release ${plan.previous.slice(0, 12)}`,
    `IN: ${plan.included.length} commits, ${plan.merged.length} branches`,
    `MISSED: ${plan.missed.length} branches${plan.missed.length ? "" : ", nothing left out"}`,
    ...plan.missed.flatMap(({ branch, sha, commits }) => [`  ${branch} ${sha.slice(0, 12)}, ${commits.length} commit${commits.length === 1 ? "" : "s"} not in`, ...commits.map(commit => `      ${commit.sha.slice(0, 12)} ${commit.subject}`)]),
    ...(plan.empty.length ? [`NO CHANGE OF THEIR OWN SEEN: ${plan.empty.join(", ")}`] : []),
  ].join("\n");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2), options = { repo: "." };
  const rest = [];
  while (args.length) {
    const arg = args.shift();
    if (["--previous", "--tip", "--repo", "--out"].includes(arg) && args.length) options[arg.slice(2)] = args.shift();
    else rest.push(arg);
  }
  if (rest.length !== 1 || rest[0].startsWith("-") || !options.previous) { console.error(USAGE); process.exit(2); }
  try {
    const plan = planCut({ ...options, version: rest[0] });
    if (options.out) writeFileSync(options.out, `${JSON.stringify(plan, null, 2)}\n`);
    console.log(printCut(plan));
  } catch (error) { console.error(`STOP: ${error.message}`); process.exit(1); }
}
