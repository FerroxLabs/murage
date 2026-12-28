#!/usr/bin/env node
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The page the owner reads before saying yes to a release, made from the cut commit and the evidence for it. It only reads.
//
//   node scripts/release-yes-page.mjs --cut <cut.json> --public <public commit> [--promised <file>]
//        [--ran linux=<dir>] [--ran mac=<dir>] [--ran windows=<dir>] [--failures <compare.json>]...
//        [--sums <SHA256SUMS>] [--receipts <dir>] [--canaries <file>] [--gaps <file>] [--left-out <file>] [--out <page.md>]
//
// Run it in a checkout of the cut commit: the expected tests come from the lists in that commit. A changed or new ci/*.txt stops it.
// The public commit has to be the cut or its public copy: only files of the cut, each unchanged; for any other commit no page is made. Both commits must be in the checkout.
//   --cut        written by scripts/release-cut.mjs --out
//   --promised   one line per promise: id <TAB> branch, or commit <TAB> what the owner was told. # starts a comment
//   --ran        a folder with a file COMMIT (the cut or the public commit, 40 hex) and the Vitest JSON reports (*.json) and logs of that system.
//                A log of node --test names no file, so those files stay an open point of their own
//   --failures   written by scripts/release-red-compare.mjs --json. Give one per run
//   --sums, --receipts   the staged SHA256SUMS and the real-engine receipts (scripts/release-canary/real-engine-receipts.mjs)
//   --canaries   verdict lines of the installed-app runs: MAC|WIN|LINUX PASS|FAIL <version> <first 12 of either commit> <any words>
//   --gaps       open points a person knows of, one per line. With none, a file that says "# none known"
//   --left-out   what the public copy may leave out, one path per line: "X" is X and everything under it, "!X" keeps exactly X (the drop
//                list of the tool that makes the copy). Every other file of the cut that is not in the public copy is an open point
//
// Whatever is not given, cannot be read, or names another build is printed as an open point. Nothing missing ever counts as good.
// Exit codes: 0 no open point, 1 the page has open points, 2 no page could be made.
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { configGateRunners, nodeGateFiles, readLists, select } from "./ci-test-tiers.mjs";
import { installedRuns, rows } from "./release-canary/installed-runs.mjs";
import { RECEIPT_ENGINES, parseSums, readReceipts, verifyReceipts } from "./release-canary/real-engine-receipts.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
export const SYSTEMS = { linux: "Linux", mac: "Mac", windows: "Windows" };
const TEST_FILE = String.raw`[\w@.()[\]/-]+\.(?:node-)?test\.[cm]?[jt]sx?`;
const same = (sha, build) => /^[0-9a-f]{40}$/.test(sha) && [build.commit, build.public].includes(sha);

/** Throws unless `copy` is the public copy of `cut`: every file in it is the same file in the cut. The copy leaves internal files
 * out and has its own history, so neither its tree nor its parents can be compared. Returns the files it leaves out. */
export function publicCopy(repo, cut, copy) {
  if (copy === cut) return [];
  const files = (commit, name) => {
    const { status, stdout } = spawnSync("git", ["-C", repo, "ls-tree", "-r", "-z", `${commit}^{commit}`], { encoding: "utf8", maxBuffer: 1 << 28 });
    if (status !== 0) throw new Error(`the ${name} commit ${commit.slice(0, 12)} cannot be read in this checkout; fetch it first`);
    return new Map(stdout.split("\0").filter(Boolean).map(entry => { const at = entry.indexOf("\t"); return [entry.slice(at + 1), entry.slice(0, at)]; }));
  };
  const there = files(cut, "cut"), here = files(copy, "public");
  const foreign = [...here].filter(([path, entry]) => there.get(path) !== entry).map(([path]) => path);
  if (foreign.length || !here.size) throw new Error(`the public commit ${copy.slice(0, 12)} is not a copy of the cut ${cut.slice(0, 12)}: ${foreign.length ? `${foreign.length} files are not the cut's (${foreign.slice(0, 3).join(", ")})` : "it holds no file"}`);
  return [...there.keys()].filter(path => !here.has(path));
}

/** The files among `missing` that the drop list does not name. */
export function notAllowedOut(file, missing) {
  const list = rows(file).map(line => line.trim()), keep = new Set(list.filter(line => line.startsWith("!")).map(line => line.slice(1)));
  const drop = list.filter(line => !line.startsWith("!")).map(line => line.replace(/\/+$/, ""));
  return missing.filter(path => keep.has(path) || !drop.some(entry => path === entry || path.startsWith(`${entry}/`)));
}

/** The gate test files a full run on `os` must execute, from this commit's own lists. */
export function expectedTests(os, root = ROOT) {
  const vitest = [undefined, ...configGateRunners(root)].flatMap(config => select({ tier: "gate", os, ...(config ? { config } : {}) }, root).files);
  const { gate } = readLists(root);
  const node = nodeGateFiles(root).filter(file => gate.get(file)?.oses.includes(os));
  return [...new Set([...vitest, ...node])].sort();
}

/** What the reports and logs in `dir` prove: file -> "ran" | "failed" | "skipped" (every test in it skipped). */
export function executedTests(dir, build) {
  let commit;
  try { commit = readFileSync(join(dir, "COMMIT"), "utf8").trim(); } catch { throw new Error("no COMMIT file, so it is not known which build ran"); }
  if (!same(commit, build)) throw new Error(`the run is of ${commit.slice(0, 12) || "an unnamed commit"}, not of this build`);
  const files = new Map(), rank = { skipped: 0, ran: 1, failed: 2 };
  const note = (file, state) => { if (!files.has(file) || rank[state] > rank[files.get(file)]) files.set(file, state); };
  const names = readdirSync(dir, { recursive: true }).map(String).filter(name => /\.(?:json|log|txt)$/.test(name)).sort();
  if (!names.length) throw new Error("no test report in the folder");
  for (const name of names) {
    const text = readFileSync(join(dir, name), "utf8");
    if (name.endsWith(".json")) {
      let report;
      try { report = JSON.parse(text); } catch { throw new Error(`${name} is not a readable report`); }
      if (!Array.isArray(report?.testResults)) throw new Error(`${name} is not a Vitest report`);
      let failed = false;
      for (const result of report.testResults) {
        const tests = (result.assertionResults ?? []).map(test => test.status);
        const path = String(result.name).replaceAll("\\", "/");
        const file = new RegExp(`(?:^|/)((?:apps|ci|cloudflare|companion|electron|extensions|installer|native|scripts|server|shared|skills|skills-library|src|test|testing|tests|tools)/${TEST_FILE})$`).exec(path)?.[1] ?? path;
        failed ||= result.status === "failed" || tests.includes("failed");
        note(file, result.status === "failed" || tests.includes("failed") ? "failed" : tests.includes("passed") ? "ran" : "skipped");
      }
      // An error outside every test fails the run and marks no file.
      if (report.success === false && !failed) throw new Error(`${name} says the run failed and names no failed test`);
      continue;
    }
    // The default reporter closes each file with one line: a mark, the path and the test count.
    let failure = false, error = false;
    for (const line of text.replace(/\x1b\[[0-9;]*m/g, "").split(/\r?\n/)) {
      error ||= /^(?:\S+Z )?\s*(?:Errors\s+\d+ errors?\s*$|(?:##\[error\])?Process completed with exit code [1-9])/.test(line);
      const match = new RegExp(String.raw`^(?:\S+Z )?\s*([✓❯×↓])\s+(?:\|[^|]+\|\s+)?(${TEST_FILE}) \((\d+) tests?(?: \| ([^)]*))?\)`).exec(line);
      if (!match) continue;
      const failed = /\b\d+ failed/.test(match[4] ?? ""), skipped = Number(/(\d+) skipped/.exec(match[4] ?? "")?.[1] ?? 0);
      failure ||= failed || match[1] === "×";
      note(match[2], failed || match[1] === "×" ? "failed" : skipped >= Number(match[3]) || match[1] === "↓" ? "skipped" : "ran");
    }
    if (error && !failure) throw new Error(`${name} says the run failed and names no failed test`);
  }
  return files;
}

export function promises(file, cut) {
  const list = rows(file);
  if (!list.length) throw new Error("the file names no promise");
  return list.map(line => {
    const [id, where, what] = line.split("\t");
    if (!id || !where || !what) throw new Error(`cannot read the promise "${line.slice(0, 60)}": need id, branch or commit, words, split by tabs`);
    const kept = cut.merged.includes(where) || (/^[0-9a-f]{7,40}$/.test(where) && (cut.included.some(entry => entry.sha.startsWith(where)) || cut.commit.startsWith(where)));
    return { id, where, what, kept };
  });
}

/** One line per engine, each judged alone by the check that also guards the publish step. */
export function engineReceipts(dir, sumsFile, sha) {
  const receipts = readReceipts(dir), sums = parseSums(readFileSync(sumsFile, "utf8"));
  const all = verifyReceipts({ receipts, sha, sums, dir });
  return { ok: all.ok, reason: all.reason, engines: RECEIPT_ENGINES.map(engine => ({ engine, there: receipts.some(receipt => receipt?.engine === engine) })) };
}

export function buildPage(input, root = ROOT) {
  const { cut } = input, build = { commit: cut.commit, public: input.public };
  const open = [], out = [];
  const gap = text => { open.push(text); return text; };
  const attempt = (label, value, use) => {
    if (value === undefined) { out.push(`${gap(`${label}: not given`)}.`); return; }
    try { use(value); } catch (error) { out.push(`${gap(`${label}: ${error.code === "ENOENT" ? "file not found" : error.message}`)}.`); }
  };

  out.push("## What is in", "", `${cut.included.length} change${cut.included.length === 1 ? "" : "s"} from ${cut.merged.length} branches since the last release.`, "", ...cut.included.map(entry => `- ${entry.subject}`));
  // A change that was taken back still counts as in, so its promise would show as kept.
  for (const { subject } of cut.included) if (/^revert\b/i.test(subject)) gap(`Taken back, check what was promised: ${subject}`);

  out.push("", "## The public copy", "");
  if (!input.missing) out.push(`${gap("Public copy: not compared with the cut")}.`);
  else if (!input.missing.length) out.push("It holds every file of the cut, unchanged.");
  else {
    out.push(`It leaves out ${input.missing.length} files of the cut; every other file is the same.`);
    attempt("List of what the public copy may leave out", input["left-out"], file => {
      const wrong = notAllowedOut(file, input.missing);
      if (wrong.length) out.push("", `${gap(`Public copy: ${wrong.length} files are missing that the list does not allow`)}:`, "", ...wrong.map(path => `- ${path}`));
    });
  }

  out.push("", "## Promised but not in", "");
  attempt("List of promises", input.promised, file => {
    const list = promises(file, cut), missing = list.filter(promise => !promise.kept);
    out.push(`${list.length - missing.length} of ${list.length} promises are in.`, ...missing.map(promise => `- ${promise.id}: ${promise.what} (${promise.where})`));
    if (missing.length) gap(`${missing.length} promised ${missing.length === 1 ? "change is" : "changes are"} not in`);
  });
  if (cut.missed.length) out.push("", `${gap(`${cut.missed.length} branches of this version have changes that missed the cut`)}: ${cut.missed.map(entry => entry.branch).join(", ")}.`);
  if (cut.empty.length) out.push("", `Branches that show no change of their own: ${cut.empty.join(", ")}.`);

  out.push("", "## Tests: expected and run", "", "| System | Expected files | Run | Not run or not named | Skipped whole | With a failure |", "|---|---|---|---|---|---|");
  const details = [], { gate } = readLists(root), node = new Set(nodeGateFiles(root)), failing = new Map();
  for (const [os, label] of Object.entries(SYSTEMS)) {
    const expected = expectedTests(os, root);
    let ran;
    try {
      if (!input.ran?.[os]) throw new Error("no run given");
      ran = executedTests(input.ran[os], build);
    } catch (error) {
      out.push(`| ${label} | ${expected.length} | 0 | ${expected.length} | ? | ? |`);
      details.push(`- ${gap(`${label} tests: ${error.message}`)}.`);
      continue;
    }
    const absent = expected.filter(file => !ran.has(file)), skipped = expected.filter(file => ran.get(file) === "skipped"), failed = [...ran.keys()].filter(file => ran.get(file) === "failed").sort();
    out.push(`| ${label} | ${expected.length} | ${expected.length - absent.length - skipped.length} | ${absent.length} | ${skipped.length} | ${failed.length} |`);
    const unnamed = absent.filter(file => node.has(file)), unrun = absent.filter(file => !node.has(file));
    if (unrun.length) { gap(`${label}: ${unrun.length} expected test files did not run`); details.push(`- ${label}, not run: ${unrun.join(", ")}`); }
    if (unnamed.length) { gap(`${label}: ${unnamed.length} Node test files are not shown to have run`); details.push(`- ${label}, Node tests that no report names: ${unnamed.join(", ")}`); }
    if (skipped.length) { gap(`${label}: ${skipped.length} expected test files skipped every test`); details.push(`- ${label}, skipped whole: ${skipped.join(", ")}`); }
    for (const file of failed) failing.set(file, [...(failing.get(file) ?? []), label]);
  }
  out.push("", ...details);
  if (failing.size) {
    gap(`${failing.size} test files have a failure`);
    out.push("", "What the failing files protect:", "", ...[...failing].sort().map(([file, systems]) => `- ${file} (${systems.join(", ")}): ${gate.get(file)?.reason ?? "not one of the gate tests"}`));
  }

  out.push("", "## Failures: new and old", "");
  if (!input.failures?.length) out.push(`${gap("Comparison with the last release: not given")}.`);
  for (const file of input.failures ?? []) attempt("Comparison with the last release", file, path => {
    const result = JSON.parse(readFileSync(path, "utf8"));
    if (!same(result.sha, build)) throw new Error(`run ${result.run} is of ${String(result.sha).slice(0, 12)}, not of this build`);
    // "Old" means old in the last release, so the older run must be of that commit or its public copy.
    try {
      const lost = publicCopy(root, cut.previous, String(result.olderSha));
      if (lost.length && (!input["left-out"] || notAllowedOut(input["left-out"], lost).length)) throw new Error("not the whole release");
    } catch { gap(`run ${result.older}, taken for the last release, is of ${String(result.olderSha).slice(0, 12)}; that this is the last release ${cut.previous.slice(0, 12)} or its public copy is not shown`); }
    const list = (key, words) => {
      const names = result.jobs.flatMap(job => job[key].map(test => `${test} [${job.name}]`));
      out.push(`${words}: ${names.length}`, ...names.map(name => `- ${name}`), "");
      return names.length;
    };
    out.push(`Run ${result.run} against ${result.older}.`, "");
    if (list("fresh", "New")) gap(`run ${result.run} has new failures`);
    if (list("old", "Already failing before")) gap(`run ${result.run} has old failures`);
    list("gone", "Failing before, not now");
    const vague = result.jobs.filter(job => job.noName).map(job => job.name);
    if (vague.length) out.push(`- ${gap(`run ${result.run}: ${vague.length} red jobs name no test in one of the two runs (${vague.join(", ")})`)}`);
    if (result.unread.length) out.push(`- ${gap(`run ${result.run}: ${result.unread.length} logs could not be read, so their failures are unknown`)}`);
    if (result.unfinished.length) out.push(`- ${gap(`run ${result.run}: ${result.unfinished.length} jobs prove nothing, missing or without a result: ${result.unfinished.map(({ run, job, why }) => `${job} (run ${run}: ${why})`).join(", ")}`)}`);
  });

  out.push("", "## Tried as an installed app", "");
  attempt("Installed-app runs", input.canaries, file => {
    for (const { label, verdict, words } of installedRuns(file, build, cut.version)) {
      if (!verdict) out.push(`- ${gap(`${label}: not run on this build`)}`);
      else if (verdict === "FAIL") out.push(`- ${gap(`${label}: FAILED${words ? `, ${words}` : ""}`)}`);
      else out.push(`- ${label}: passed${words ? `, ${words}` : ""}`);
    }
  });
  attempt("Real turns on every engine", input.receipts && input.sums ? input.receipts : undefined, dir => {
    const { ok, reason, engines } = engineReceipts(dir, input.sums, build.public);
    out.push(`- ${ok ? "Real engines: all five passed on the signed files" : gap(`Real engines: ${reason}`)}`, ...engines.filter(entry => !entry.there).map(entry => `- ${entry.engine}: no receipt`));
  });

  attempt("Known open points", input.gaps, file => {
    const known = rows(file);
    if (!known.length && !/^# none known\s*$/m.test(readFileSync(file, "utf8"))) throw new Error('the file names none and does not say "# none known"');
    for (const line of known) gap(line.replace(/^- /, ""));
  });
  const head = [`# Murage ${cut.version}: your yes or no`, "", `Build ${cut.commit.slice(0, 12)}, public ${input.public.slice(0, 12)}. Cut ${cut.at.slice(0, 16).replace("T", " ")} UTC.`, "",
    open.length ? `**${open.length} open point${open.length === 1 ? "" : "s"}.** A yes accepts them by name.` : "**No open points.**", "", ...open.map(text => `- ${text}`), ""];
  return { page: `${[...head, ...out].join("\n").replace(/\n{3,}/g, "\n\n").trimEnd()}\n`, open };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const input = { ran: {}, failures: [] }, args = process.argv.slice(2);
  try {
    while (args.length) {
      const key = args.shift(), value = args.shift();
      if (value === undefined) throw new Error(`${key} needs a value`);
      if (key === "--ran") { const [os, dir] = [value.slice(0, value.indexOf("=")), value.slice(value.indexOf("=") + 1)]; if (!Object.hasOwn(SYSTEMS, os) || !dir) throw new Error("--ran needs linux=, mac= or windows= and a folder"); input.ran[os] = dir; }
      else if (key === "--failures") input.failures.push(value);
      else if (["--cut", "--public", "--promised", "--sums", "--receipts", "--canaries", "--gaps", "--left-out", "--out"].includes(key)) input[key.slice(2)] = value;
      else throw new Error(`unknown option ${key}`);
    }
    if (!input.cut || !/^[0-9a-f]{40}$/.test(input.public ?? "")) throw new Error("--cut <cut.json> and --public <40 hex> are needed");
    input.cut = JSON.parse(readFileSync(input.cut, "utf8"));
    const head = spawnSync("git", ["-C", ROOT, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout?.trim();
    if (![input.cut.commit, input.public].includes(head)) throw new Error(`this checkout is at ${head?.slice(0, 12) || "no commit"}, not at the cut ${input.cut.commit.slice(0, 12)}`);
    // The expected tests are read from these files, so they have to be the committed ones.
    const lists = spawnSync("git", ["-C", ROOT, "status", "--porcelain", "--untracked-files=all", "--", "ci/*.txt"], { encoding: "utf8" });
    if (lists.status !== 0) throw new Error("the test lists of this checkout cannot be compared with its commit");
    if (lists.stdout.trim()) throw new Error(`the test lists of this checkout are not the committed ones: ${lists.stdout.trim().split("\n").map(line => line.trim().split(/\s+/).slice(1).join(" ")).join(", ")}`);
    input.missing = publicCopy(ROOT, input.cut.commit, input.public);
    const { page, open } = buildPage(input);
    if (input.out) { writeFileSync(input.out, page); console.log(`${relative(process.cwd(), resolve(input.out))}: ${open.length} open points`); } else process.stdout.write(page);
    process.exitCode = open.length ? 1 : 0;
  } catch (error) { console.error(`STOP: ${error.message}`); process.exitCode = 2; }
}
