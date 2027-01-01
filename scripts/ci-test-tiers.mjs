#!/usr/bin/env node
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Which Vitest files block a release, and on which OSes (docs/testing.md, "GATE and EXTENDED tests").
//
//   ci/gate-tests.txt      path <TAB> OSes <TAB> the user failure the test prevents. Blocking in ci.yml.
//   ci/extended-tests.txt  path <TAB> note. Runs on Linux in ci.yml's "extended (non-blocking)" job.
//   ci/private-only.txt    directory <TAB> why. The public source snapshot leaves these directories out whole.
//
// Every file vite.config.ts includes must be in exactly one list. Tests over 60 s or with a wall-clock budget
// carry the `nightly` / `perf-budget` tags and run in nightly.yml, wherever their file is listed.
// Every *.node-test.mjs/ts must be reached by a blocking Node runner in ci.yml or nightly.yml.
//
//   node scripts/ci-test-tiers.mjs check
//   node scripts/ci-test-tiers.mjs list --tier gate|extended|nightly [--os linux|mac|windows] [--shard i/n] [--skip path]... [--config vitest.<name>.config.ts]
//                                       [--scope per-change] [--plan mac-full|windows|ubuntu]
//       Prints one vitest argument per line: the selected files, then `--exclude <file>` for every other test
//       file whose path contains a selected path (Vitest matches positional filters by substring).
//       A test file that a root vitest.*.config.ts names runs only through that config (its transform, pool and
//       environment): plain lists leave it out, and `--config vitest.<name>.config.ts` selects the gate files it owns.
//       check refuses an owned gate file unless a blocking ci.yml step lists that config.
//       --scope per-change (ci.yml, MAIN-RULING r202): on --os mac only the Mac-specific gate files of ci/mac-tests.txt;
//       every other OS keeps its full list. --plan mac-full (mac-full.yml, the full Mac Vitest gate on the release candidate):
//       --shard i/73 takes shard i of ci/mac-full-plan.tsv, the measured duration-balanced plan; a gate file the plan does
//       not know yet is dealt to a shard by the hash order, so no file is left out. --plan windows (ci.yml) does the same with
//       ci/windows-plan.tsv, measured on GitHub-hosted windows-latest, and --plan ubuntu with ci/ubuntu-plan.tsv.
//   node scripts/ci-test-tiers.mjs skipped --os linux|mac|windows [--error] --report <vitest JSON report>...
//       After a gate shard: prints a ::warning:: for every gate file listed for that OS whose tests all reported skipped
//       (tests tagged nightly or perf-budget are not counted; ci/skip-by-design.txt names the files skipped on purpose).
//       It never changes which tests run. With --error it prints ::error:: instead and exits 1 when it lists a file or reads
//       no report: the flip MAIN makes after one full CI run per OS (ledger SC11b).
//   node scripts/ci-test-tiers.mjs run-node [--exclude path/glob] [--shard i/n] <node-test globs>...
//       Expands quoted globs, then runs Node with bounded file concurrency; preserves failures.
//   node scripts/ci-test-tiers.mjs import <tiers.tsv>
//       Rewrites both lists from a tier table (path, decision, reason, ...). GATE/KEEP rows are gate files; every
//       other decision (EXTENDED, MERGE, DELETE) is extended until its change lands; a NIGHTLY file is listed in
//       extended with the note "nightly": the extended job leaves it out and nightly.yml runs it whole. A gate file already
//       listed keeps its OSes; a new one gets them from its own platform guards (see deriveOses).

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, globSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

import { isolatedConfigFor } from "./run-isolated-human-specs.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const GATE = "ci/gate-tests.txt";
const EXTENDED = "ci/extended-tests.txt";
const BY_DESIGN = "ci/skip-by-design.txt";
const PRIVATE_ONLY = "ci/private-only.txt";
const MAC_SET = "ci/mac-tests.txt";
/** Measured duration-balanced shard plans, one OS each: --plan <name>. */
const PLANS = { "mac-full": { os: "mac", path: "ci/mac-full-plan.tsv" }, windows: { os: "windows", path: "ci/windows-plan.tsv" },
  ubuntu: { os: "linux", path: "ci/ubuntu-plan.tsv" } };
export const OSES = ["linux", "mac", "windows"];

function fail(message) {
  throw new Error(`ci-test-tiers: ${message}`);
}

/** The test files vite.config.ts includes (its `include` and `exclude` lists, plus node_modules). */
export function vitestFiles(root = ROOT) {
  const config = readFileSync(join(root, "vite.config.ts"), "utf8");
  const block = name => {
    const match = config.match(new RegExp(`\\b${name}:\\s*\\[([\\s\\S]*?)\\]`));
    return match ? [...match[1].matchAll(/"([^"]+)"/g)].map(m => m[1]) : [];
  };
  const include = block("include");
  if (!include.length) fail("could not read test.include from vite.config.ts");
  const exclude = new Set(block("exclude"));
  const files = new Set();
  for (const pattern of include) {
    for (const file of globSync(pattern, { cwd: root, exclude: path => /(^|\/)node_modules(\/|$)/.test(path) })) {
      const posix = file.split("\\").join("/");
      if (!exclude.has(posix)) files.add(posix);
    }
  }
  return [...files].sort();
}

const nodeTestPath = /\.(?:node-test|test)\.(?:[cm]?[jt]s)$/;
const generatedDirectory = /(^|[/\\])(?:node_modules|\.git|\.next|dist|dist-server|release)([/\\]|$)/;

/** Discover independently of the runners: an orphan must not disappear from the inventory. */
export function nodeTestFiles(root = ROOT) {
  return [...globSync("**/*.node-test.{js,cjs,mjs,ts,cts,mts}", { cwd: root, exclude: path => generatedDirectory.test(path) })]
    .map(file => file.replaceAll("\\", "/")).sort();
}

/** The same glob expansion/exclusions are used by the checker and the Node runner. */
export function expandNodeTests(args, root = ROOT) {
  const excluded = new Set();
  const patterns = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--exclude") {
      if (!args[i + 1]) fail("--exclude needs a path or glob");
      for (const file of globSync(args[++i], { cwd: root })) excluded.add(file.replaceAll("\\", "/"));
    } else if (nodeTestPath.test(args[i])) patterns.push(args[i]);
  }
  return [...new Set(patterns.flatMap(pattern => [...globSync(pattern, { cwd: root })]
    .map(file => file.replaceAll("\\", "/"))))].filter(file => !excluded.has(file)).sort();
}

/** Node tests reached by blocking CI/nightly steps, including package-script indirection.
 * Merely defining an unused package script is not wiring. This deliberately recognises
 * direct node --test commands and our glob runner, not arbitrary shell/JS source text.
 */
export function nodeGateFiles(root = ROOT) {
  const scripts = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts ?? {};
  const files = new Set();
  const visit = (source, seen = new Set()) => {
    // Only count the checked simple-command/&& subset. Shell alternatives,
    // pipelines, background jobs and disabled errexit can hide a failed test.
    // Refuse the whole unrecognised list rather than guess at shell semantics.
    if (/\|\||;|(?<!\|)\|(?!\|)|(?<!&)&(?!&)|\bset\s+\+e\b/.test(source)) return;
    for (const command of source.split(/\n|&&|\|\||;/)) {
      let words = [...command.trim().matchAll(/"([^"]*)"|'([^']*)'|([^\s]+)/g)].map(m => m[1] ?? m[2] ?? m[3]);
      // The existing Linux host-worker gate uses this exact checked root runner.
      if (words[0] === "sudo" && words[1] === "-E" && words[2] === "$(command -v node)" && words[3] === "--test") words = ["node", ...words.slice(3)];
      if (words[0] === "node" && (words.includes("--test") || (words[1] === "scripts/ci-test-tiers.mjs" && words[2] === "run-node"))) {
        for (const file of expandNodeTests(words, root)) files.add(file);
      } else if (words[0] === "pnpm" || (words[0] === "npm" && words[1] === "run")) {
        const name = words[1] === "run" ? words[2] : words[1];
        if (scripts[name] && !seen.has(name)) visit(scripts[name], new Set([...seen, name]));
      }
    }
  };
  for (const workflow of ["ci.yml", "nightly.yml"]) {
    const path = join(root, ".github/workflows", workflow);
    if (!existsSync(path)) continue;
    const config = parse(readFileSync(path, "utf8"));
    for (const job of Object.values(config.jobs ?? {})) {
      if (job["continue-on-error"] || disabled(job.if) || job.defaults?.run?.["working-directory"]) continue;
      for (const step of job.steps ?? []) {
        if (!step.run || step["continue-on-error"] || disabled(step.if) || step["working-directory"]) continue;
        visit(step.run);
      }
    }
  }
  return [...files].sort();
}

function parseOses(value, where) {
  if (value === "all") return [...OSES];
  const list = value.split("+");
  for (const os of list) if (!OSES.includes(os)) fail(`${where}: unknown OS "${os}" (use all, or ${OSES.join(", ")} joined by +)`);
  return list;
}

/** Test files named by a root vitest.*.config.ts: file -> the configs that own it. */
export function configOwnedFiles(root = ROOT) {
  const owned = new Map();
  for (const config of globSync("vitest.*.config.ts", { cwd: root }).sort()) {
    for (const [, file] of readFileSync(join(root, config), "utf8").matchAll(/["']([^"'\s]+\.test\.[cm]?[jt]sx?)["']/g)) {
      owned.set(file, [...new Set([...(owned.get(file) ?? []), config])]);
    }
  }
  return owned;
}

const disabled = condition => condition === false || condition === 0 ||
  (typeof condition === 'string' && /^(?:false|0|null|''|"")$/.test(condition.trim().replace(/^\$\{\{\s*([\s\S]*?)\s*\}\}$/, '$1').trim()));

/** Configs that a blocking ci.yml step runs through `ci-test-tiers.mjs list --tier gate --config <config>`. */
export function configGateRunners(root = ROOT) {
  const path = join(root, ".github/workflows/ci.yml");
  const configs = new Set();
  if (!existsSync(path)) return configs;
  for (const job of Object.values(parse(readFileSync(path, "utf8")).jobs ?? {})) {
    if (job["continue-on-error"] || disabled(job.if)) continue;
    for (const step of job.steps ?? []) {
      if (!step.run || step["continue-on-error"] || disabled(step.if)) continue;
      // A step that lists gate files by config wires every root Vitest config its own text names (a loop over them counts).
      const run = String(step.run);
      if (!run.split("\n").some(line => /scripts\/ci-test-tiers\.mjs\s+list\b/.test(line) && /--tier\s+gate\b/.test(line) && /--config\s/.test(line))) continue;
      for (const [config] of run.matchAll(/\bvitest\.[\w-]+\.config\.ts\b/g)) configs.add(config);
    }
  }
  return configs;
}

/** Both lists, validated: no repeated row, no file in both, every gate row has OSes and a reason. A file may carry two valid
 * gate rows with different reasons (two merged branches each published one; MAIN ruling 2026-11-18 00:32Z): it blocks on the
 * union of their OSes and keeps both reasons, so a second row can only widen the gate. */
export function readLists(root = ROOT) {
  const rows = file => readFileSync(join(root, file), "utf8").split("\n")
    .map((line, index) => ({ line, where: `${file}:${index + 1}` }))
    .filter(({ line }) => line.trim() && !line.startsWith("#"));
  const gate = new Map();
  for (const { line, where } of rows(GATE)) {
    const [path, oses, reason] = line.split("\t");
    if (!path || !oses || !reason?.trim()) fail(`${where}: need "path<TAB>OSes<TAB>the user failure it prevents"`);
    const row = { oses: parseOses(oses, where), osText: oses, reason: reason.trim() };
    const first = gate.get(path);
    if (first) {
      if (first.reason.split("; ").includes(row.reason)) fail(`${where}: ${path} is listed twice with the same reason`);
      const union = OSES.filter(os => first.oses.includes(os) || row.oses.includes(os));
      gate.set(path, { oses: union, osText: union.length === OSES.length ? "all" : union.join("+"), reason: `${first.reason}; ${row.reason}` });
      continue;
    }
    gate.set(path, row);
  }
  const extended = new Map();
  for (const { line, where } of rows(EXTENDED)) {
    const [path, note = ""] = line.split("\t");
    if (extended.has(path)) fail(`${where}: ${path} is listed twice`);
    if (gate.has(path)) fail(`${where}: ${path} is in both lists`);
    extended.set(path, note);
  }
  return { gate, extended };
}

/** ci/private-only.txt: directory <TAB> why. A listed file under one of these directories counts as left out of this tree
 * (it runs in every tree that has it) only when nothing of the directory is here: the public snapshot drops it whole. A file
 * missing from a directory that is here is still stale, and so is every other listed file that is missing. */
export function privateOnlyLeftOut(root = ROOT) {
  const dirs = new Set();
  if (existsSync(join(root, PRIVATE_ONLY))) readFileSync(join(root, PRIVATE_ONLY), "utf8").split("\n").forEach((line, index) => {
    if (!line.trim() || line.startsWith("#")) return;
    const where = `${PRIVATE_ONLY}:${index + 1}`;
    const [dir, reason] = line.split("\t");
    if (!dir || !reason?.trim() || !/^[\w.-]+(?:\/[\w.-]+)*$/.test(dir) || dir.split("/").some(part => /^\.+$/.test(part))) fail(`${where}: need "directory<TAB>why the public snapshot leaves it out"`);
    if (dirs.has(dir)) fail(`${where}: ${dir} is listed twice`);
    dirs.add(dir);
  });
  const absent = [...dirs].filter(dir => !existsSync(join(root, dir)));
  return file => absent.some(dir => file.startsWith(`${dir}/`));
}

const guardCall = /(?:describe|it|test)\.(skipIf|runIf)\(/;

export function check(root = ROOT) {
  return checkFiles(root, readLists(root), vitestFiles(root));
}

export async function checkRepository() {
  const lists = readLists(ROOT);
  const files = vitestFiles(ROOT);
  const sources = new Map();
  // Overlap cold Windows reads without opening the whole suite at once.
  const gate = files.filter(file => lists.gate.has(file));
  for (let i = 0; i < gate.length; i += 32) {
    await Promise.all(gate.slice(i, i + 32).map(async file => {
      sources.set(file, await readFile(join(ROOT, file), "utf8"));
    }));
  }
  return checkFiles(ROOT, lists, files, sources);
}

function checkFiles(root, { gate, extended }, files, sources) {
  const nodeFiles = nodeTestFiles(root);
  const wired = new Set(nodeGateFiles(root));
  const known = new Set([...files, ...nodeFiles, ...wired]);
  const unlisted = files.filter(file => !gate.has(file) && !extended.has(file));
  const leftOut = privateOnlyLeftOut(root);
  const missing = [...gate.keys(), ...extended.keys()].filter(file => !known.has(file));
  const stale = missing.filter(file => !leftOut(file));
  const problems = [
    ...unlisted.map(file => `unclassified test file: ${file} (add it to ${GATE} or ${EXTENDED}; see docs/testing.md)`),
    ...stale.map(file => `listed but not a configured test file: ${file}`),
    ...nodeFiles.filter(file => !wired.has(file)).map(file => `unwired node-test file: ${file} (add a blocking CI/nightly Node runner)`),
  ];
  // A gate row may claim only OSes where the file's body runs: a whole-file skip there passes that OS's shard with nothing tested.
  const vitest = new Set(files);
  for (const [file, { oses, osText }] of gate) {
    if (!vitest.has(file) || !existsSync(join(root, file))) continue;
    const source = sources?.get(file) ?? readFileSync(join(root, file), "utf8");
    // Only a guard can make an imported platform flag restrict the file's OSes.
    if (!guardCall.test(source)) continue;
    const runs = guardedOses(source, importedPlatformNames(root, file, source));
    if (runs === PLATFORM_GUARD) {
      if (osText === "all") problems.push(`gate file ${file} claims all but a platform guard decides where its whole body runs: list the OSes it runs on (linux+mac+windows when it runs on all three)`);
      continue;
    }
    const skipped = oses.filter(os => runs !== "all" && !runs.split("+").includes(os));
    if (skipped.length) problems.push(`gate file ${file} claims ${skipped.join("+")} but its whole body skips there (runs on ${runs}): make it run there or list only ${runs}`);
  }
  const runners = configGateRunners(root);
  for (const [file, configs] of configOwnedFiles(root)) {
    if (!gate.has(file)) continue;
    for (const config of configs.filter(config => !runners.has(config))) {
      problems.push(`gate file ${file} runs only through ${config}: add a blocking ci.yml step that runs \`ci-test-tiers.mjs list --tier gate --config ${config}\``);
    }
  }
  for (const [file, { where }] of readByDesign(root)) if (!gate.has(file)) problems.push(`${where}: ${file} is not a gate file`);
  if (existsSync(join(root, MAC_SET))) {
    const listed = new Set(readMacSet(root));
    const ruled = macSpecificFiles(root, gate, sources);
    for (const file of ruled) if (!listed.has(file)) problems.push(`${MAC_SET}: ${file} is a Mac-specific test file and must be listed`);
    for (const file of listed) if (!ruled.includes(file)) problems.push(`${MAC_SET}: ${file} is not a Mac-specific test file`);
  }
  problems.push(...deadHumanSpecs(root));
  // The release run checks the capability database; every wave runs this check first, so a new route family with no
  // place in scripts/build-capabilities.mjs or a stale shared/capability-db.ts fails here, not in the release run.
  const capdb = join(root, "scripts/build-capability-db.mjs");
  if (existsSync(capdb)) {
    const run = spawnSync(process.execPath, [capdb, "--check"], { cwd: root, encoding: "utf8" });
    if (run.status !== 0) problems.push(`capability db: \`node scripts/build-capability-db.mjs --check\` failed: ${`${run.stderr ?? ""}${run.stdout ?? ""}`.trim() || run.error?.message || `exit ${run.status}`}`);
  }
  return { problems, gate: gate.size, extended: extended.size, files: files.length, nodeFiles: nodeFiles.length, leftOut: missing.filter(leftOut) };
}

/** SC13: a human spec that can never run passes its CI job as "skipped": an unconditional `test.skip(true)`, `test.skip()` or
 * `test.describe.skip`, or a skip unless the Playwright project is one that no config running the file defines (first-run-import
 * wanted "desktop" under the "first-run" config). The configs that run a file: its isolated config (else playwright.config.ts)
 * and any config whose testMatch names it (a testIgnore entry does not run it). */
export function deadHumanSpecs(root = ROOT) {
  const configs = globSync(["playwright*.config.ts", "src/e2e/*.config.ts"], { cwd: root }).map(file => [file.replaceAll("\\", "/"), readFileSync(join(root, file), "utf8")]);
  const problems = [];
  for (const spec of globSync("src/e2e/*.human.spec.ts", { cwd: root }).map(file => file.replaceAll("\\", "/")).sort()) {
    const base = spec.slice("src/e2e/".length);
    const source = readFileSync(join(root, spec), "utf8");
    if (/^\s*test\.(?:(?:skip|fixme)\(\s*(?:true\b|\))|describe\.(?:skip|fixme)\()/m.test(source)) {
      problems.push(`human spec ${spec} skips tests unconditionally (test.skip(true), test.skip() or test.describe.skip): make it run or delete it`);
      continue;
    }
    const runners = configs.filter(([file, text]) => file === (isolatedConfigFor(base) ?? "playwright.config.ts") || new RegExp(`testMatch[^\\n]*${base.replaceAll(".", "\\.")}`).test(text));
    const projects = new Set(runners.flatMap(([, text]) => [...text.matchAll(/\bname:\s*["']([\w-]+)["']/g)].map(match => match[1])));
    if (!projects.size) continue;
    for (const [, wanted] of source.matchAll(/test\.skip\(\s*\w+\.project\.name\s*!==\s*["']([\w-]+)["']/g)) {
      if (!projects.has(wanted)) problems.push(`human spec ${spec} runs only on project "${wanted}", which no config running it defines (${[...projects].sort().join(", ")}): it never runs`);
    }
  }
  return problems;
}

/** ci/skip-by-design.txt: path <TAB> OSes <TAB> why the file skips all its tests there on purpose. */
function readByDesign(root = ROOT) {
  const byDesign = new Map();
  if (!existsSync(join(root, BY_DESIGN))) return byDesign;
  readFileSync(join(root, BY_DESIGN), "utf8").split("\n").forEach((line, index) => {
    if (!line.trim() || line.startsWith("#")) return;
    const where = `${BY_DESIGN}:${index + 1}`;
    const [path, oses, reason] = line.split("\t");
    if (!path || !oses || !reason?.trim()) fail(`${where}: need "path<TAB>OSes<TAB>why it skips there"`);
    if (byDesign.has(path)) fail(`${where}: ${path} is listed twice`);
    byDesign.set(path, { oses: parseOses(oses, where), where });
  });
  return byDesign;
}

/** SC11b: the gate files listed for `os` whose tests all reported skipped (or todo) in a Vitest JSON report. A static reading
 * of platform guards can miss one (a helper in another package, a runtime probe); the report is the fact. Tests tagged
 * nightly or perf-budget are left out (the shards filter them; nightly.yml runs them), and so are the by-design files. */
export function allSkippedGateFiles(report, os, root = ROOT) {
  const { gate } = readLists(root);
  const byDesign = readByDesign(root);
  const listed = [];
  for (const result of report.testResults ?? []) {
    const file = relative(root, result.name).split(sep).join("/");
    if (!gate.get(file)?.oses.includes(os) || byDesign.get(file)?.oses.includes(os)) continue;
    const counted = (result.assertionResults ?? []).filter(test => !test.tags?.some(tag => tag === "nightly" || tag === "perf-budget"));
    if (counted.length && !counted.some(test => test.status === "passed" || test.status === "failed")) listed.push(file);
  }
  return listed.sort();
}

/** A test whose behaviour is macOS's own (MAIN-RULING r202): under electron/, a darwin/macos/mac path part, or a branch on
 * process.platform (or os.platform()) against "darwin". ci/mac-tests.txt lists exactly these: the gate files whose row names mac,
 * and the Node tests with no gate row (they run through the Node runners alone). check holds it. */
const DARWIN_CHECK = /(?:process\.platform|\bplatform\(\))\s*[!=]==?\s*["']darwin["']|["']darwin["']\s*[!=]==?\s*(?:process\.platform|\bplatform\(\))/;
export function macSpecific(path, source) {
  return path.startsWith("electron/") || /(^|[/_.-])(darwin|macos|mac)([/_.-]|$)/.test(path) || DARWIN_CHECK.test(source);
}

export function macSpecificFiles(root = ROOT, gate = readLists(root).gate, sources) {
  const files = [...[...gate].filter(([, row]) => row.oses.includes("mac")).map(([file]) => file), ...nodeTestFiles(root).filter(file => !gate.has(file))];
  return files.filter(file => existsSync(join(root, file)) && macSpecific(file, sources?.get(file) ?? readFileSync(join(root, file), "utf8"))).sort();
}

function readMacSet(root) {
  return readFileSync(join(root, MAC_SET), "utf8").split("\n").filter(line => line.trim() && !line.startsWith("#"));
}

/** Shard i of a measured plan; files the plan does not name go round-robin in hash order. */
function planShardOf(files, index, count, root, path) {
  const plan = new Map();
  readFileSync(join(root, path), "utf8").split("\n").forEach((line, at) => {
    if (!line.trim() || line.startsWith("#")) return;
    const [shard, file] = line.split("\t");
    if (!(Number(shard) >= 1 && Number(shard) <= count) || plan.has(file)) fail(`${path}:${at + 1}: need "shard 1..${count}<TAB>file", each file once`);
    plan.set(file, Number(shard));
  });
  if (new Set(plan.values()).size !== count) fail(`${path} does not plan ${count} shards`);
  const unplanned = files.filter(file => !plan.has(file));
  const extra = shardOf(unplanned, index, count, false);
  return [...files.filter(file => plan.get(file) === index), ...extra].sort();
}

/** Longest file first, each to the shard with the least estimated time so far. */
function timedShardOf(files, index, count, root, path, estimate) {
  const seconds = new Map(readFileSync(join(root, path), "utf8").split("\n").filter(line => line.trim() && !line.startsWith("#"))
    .map(line => line.split("\t").slice(-2)).map(([file, time]) => [file, Number(time)]));
  const time = file => seconds.get(file) ?? estimate;
  const shards = Array.from({ length: count }, () => ({ time: 0, files: [] }));
  for (const file of [...files].sort((a, b) => time(b) - time(a) || (a < b ? -1 : 1))) {
    const lightest = shards.reduce((a, b) => b.time < a.time ? b : a);
    lightest.time += time(file); lightest.files.push(file);
  }
  return shards[index - 1].files.sort();
}

// This file alone took 63 minutes on 26 Dec 2026.
const EXTENDED_ALONE = "server/email/email-cold-1026.test.ts";

/** Stable, directory-spreading order: sort by a hash of the path, then deal round-robin. */
function shardOf(files, index, count, linuxTrain) {
  const keyed = files.map(file => [createHash("sha1").update(file).digest("hex"), file]).sort(([a], [b]) => a.localeCompare(b));
  if (!linuxTrain) return keyed.filter((_, i) => i % count === index - 1).map(([, file]) => file).sort();

  const shards = Array.from({ length: count }, () => []);
  keyed.forEach(([, file], i) => shards[i % count].push(file));
  // Fin10: a clean inventory let all learning checks run in 62 minutes.
  const learning = "server/memory/learning-send-boundary.test.ts";
  const isolated = shards.find(shard => shard.includes(learning));
  const ordinary = shards.filter(shard => shard !== isolated);
  if (isolated) {
    const displaced = isolated.filter(file => file !== learning).sort();
    isolated.splice(0, isolated.length, learning);
    displaced.forEach((file, i) => ordinary[i % ordinary.length].push(file));
  }
  // The two crash suites used 45 minutes together before their shard mates ran.
  const closing = "server/room-closing-drop.test.ts";
  const crowded = ordinary.find(shard => shard.includes(closing) && shard.includes("server/crash-interrupted-input-privacy.test.ts"));
  if (crowded) {
    const smallest = ordinary.filter(shard => shard !== crowded).reduce((a, b) => a.length <= b.length ? a : b);
    crowded.splice(crowded.indexOf(closing), 1);
    smallest.push(closing);
  }
  return shards[index - 1].sort();
}

export function select({ tier, os, shard, skip = [], config, scope, plan }, root = ROOT) {
  if (scope && scope !== "per-change") fail(`unknown --scope ${scope}`);
  if (plan && !Object.hasOwn(PLANS, plan)) fail(`unknown --plan ${plan}`);
  if (plan && !(tier === "gate" && os === PLANS[plan].os && !(scope && os === "mac"))) fail(`--plan ${plan} needs --tier gate --os ${PLANS[plan].os}${plan === "mac-full" ? " and no --scope" : ""}`);
  const { gate, extended } = readLists(root);
  const nightly = note => note.startsWith("nightly");
  let files = tier === "gate"
    ? [...gate].filter(([, entry]) => !os || entry.oses.includes(os)).map(([file]) => file)
    : [...extended].filter(([, note]) => nightly(note) === (tier === "nightly")).map(([file]) => file);
  const nodeGates = new Set(nodeGateFiles(root));
  const owned = configOwnedFiles(root);
  const leftOut = privateOnlyLeftOut(root);
  files = files.filter(file => !skip.includes(file) && !nodeGates.has(file) && !leftOut(file)
    && (config ? (owned.get(file) ?? []).includes(config) : !owned.has(file))).sort();
  if (scope === "per-change" && tier === "gate" && os === "mac") {
    const mac = new Set(readMacSet(root));
    files = files.filter(file => mac.has(file));
  }
  if (shard) {
    const [index, count] = shard.split("/").map(Number);
    if (!(count >= 1 && index >= 1 && index <= count)) fail(`bad --shard ${shard}`);
    if (tier === "extended" && count > 1 && files.includes(EXTENDED_ALONE)) {
      // The 448 completed files averaged 47.46 seconds, including the long tail.
      files = index === count ? [EXTENDED_ALONE]
        : timedShardOf(files.filter(file => file !== EXTENDED_ALONE), index, count - 1, root, "ci/extended-seconds.tsv", 47.46);
    } else {
      files = plan ? planShardOf(files, index, count, root, PLANS[plan].path)
        : scope && os === "mac" ? timedShardOf(files, index, count, root, PLANS["mac-full"].path, 1.42)
        : shardOf(files, index, count, tier === "gate" && os === "linux" && !config && count === 30);
    }
  }
  const chosen = new Set(files);
  const lowered = files.map(file => file.toLowerCase());
  const collateral = vitestFiles(root).filter(file => !chosen.has(file) && lowered.some(f => file.toLowerCase().includes(f)));
  return { files, collateral };
}

/** OSes a gate file applies to, from its location and its own top-level platform guards. Unsure means all. */
export function deriveOses(path, source) {
  if (path.startsWith("server/cloud-home/")) return "linux";
  const runs = guardedOses(source);
  return runs === PLATFORM_GUARD ? "all" : runs;
}

/** OSes on which a file's tests run, from their platform guards (at the top level or inside an unguarded describe): `describe.skipIf(process.platform === "win32")(`
 * written inline, through a top-level boolean (`const windows = process.platform === "win32"`, then `skipIf(windows)` or `runIf(!windows)`)
 * or through a top-level alias (`const posixOnly = describe.skipIf(...)`, then `posixOnly(`). A guard on anything else means all;
 * a platform-dependent guard it cannot read (`process.platform === "linux" && mounts`, a constant set from the platform) is
 * PLATFORM_GUARD, which check refuses to read as all. */
export const PLATFORM_GUARD = "unread-platform-guard";
export function guardedOses(source, platformNames = []) {
  const platform = String.raw`process\.platform\s*(===|!==)\s*["'](win32|linux|darwin)["']`;
  const booleans = new Map();
  for (const [, name, op, os] of source.matchAll(new RegExp(String.raw`^(?:const|let|var)\s+(\w+)\s*=\s*${platform}\s*;?\s*$`, "gm"))) {
    booleans.set(name, [op, os]);
  }
  // Top-level constants set from the platform, directly or through another such name (`const noHost = unavailable()`).
  const fromPlatform = new Set(platformNames);
  const declarations = [...source.matchAll(/^(?:const|let|var)\s+(\w+)\s*=([^;]*)/gm)];
  for (let grew = true; grew;) {
    grew = false;
    for (const [, name, value] of declarations) {
      if (!fromPlatform.has(name) && (/process\.platform/.test(value) || [...value.matchAll(/\w+/g)].some(([word]) => fromPlatform.has(word)))) {
        fromPlatform.add(name);
        grew = true;
      }
    }
  }
  const condition = text => {
    const inline = text.match(new RegExp(`^${platform}$`));
    if (inline) return inline.slice(1);
    const [, not, name] = text.match(/^(!?)\s*(\w+)$/) ?? [];
    const [op, os] = booleans.get(name) ?? [];
    if (op) return [not ? { "===": "!==", "!==": "===" }[op] : op, os];
    return /process\.platform/.test(text) || [...text.matchAll(/\w+/g)].some(([word]) => fromPlatform.has(word)) ? PLATFORM_GUARD : undefined;
  };
  const guard = guardCall.source + String.raw`\s*([^()]*?(?:\([^()]*\)[^()]*?)*)\s*\)`;
  const aliases = new Map();
  for (const [, name, kind, text] of source.matchAll(new RegExp(String.raw`^(?:const|let|var)\s+(\w+)\s*=\s*${guard}\s*;?\s*$`, "gm"))) {
    const resolved = condition(text);
    if (resolved) aliases.set(name, resolved === PLATFORM_GUARD ? resolved : [kind, ...resolved]);
  }
  const names = ["describe", "it", "test", ...aliases.keys()].join("|");
  const calls = [...source.matchAll(new RegExp(`^([ \\t]*)(${names})([.(].*)$`, "gm"))];
  if (!calls.length) return "all";
  // Blocks nest by indent. A test runs where its own guard and every enclosing block's guard all let it run (an
  // \`it.skipIf(...)\` inside a plain describe skips that OS as surely as a top-level guard); a block with no test-call line
  // under it (a one-line describe, tests made by a helper) counts as one test. The file runs on the union over its tests.
  const blocks = [];
  const open = [];
  for (const [, indent, head, rest] of calls) {
    while (open.length && open.at(-1).indent >= indent.length) open.pop();
    const parent = open.at(-1);
    const line = head + rest;
    const inline = line.match(new RegExp(`^${guard}`));
    const resolved = inline && condition(inline[2]);
    const match = aliases.get(head) ?? (resolved === PLATFORM_GUARD ? resolved : resolved && [inline[1], ...resolved]);
    let runs = OSES;
    if (Array.isArray(match)) {
      const [kind, op, name] = match;
      const os = { win32: "windows", linux: "linux", darwin: "mac" }[name];
      runs = (kind === "runIf") === (op === "===") ? [os] : OSES.filter(other => other !== os);
    }
    const block = { indent: indent.length, oses: (parent?.oses ?? OSES).filter(os => runs.includes(os)), unread: match === PLATFORM_GUARD || !!parent?.unread, children: 0 };
    if (parent) parent.children++;
    blocks.push(block);
    open.push(block);
  }
  const tests = blocks.filter(block => !block.children);
  const union = new Set(tests.filter(test => !test.unread).flatMap(test => test.oses));
  if (union.size === OSES.length) return "all";
  if (tests.some(test => test.unread)) return PLATFORM_GUARD;
  return union.size ? OSES.filter(os => union.has(os)).join("+") : "none";
}

/** Local names a test imports from a relative module that exports them set from the platform
 * (`export const rawAgeHost = backupAgePinForTarget(process.platform, ...)`, or a function whose signature reads such a
 * constant): a guard on one is a platform guard. A guard computed further away is not seen; see NEXT (runtime all-skipped check). */
export function importedPlatformNames(root, file, source) {
  const names = [];
  for (const [, specifiers, from] of source.matchAll(/^import\s*\{([^}]*)\}\s*from\s*["'](\.[^"']+)["']/gm)) {
    const module = join(root, dirname(file), from);
    if (!existsSync(module) || !statSync(module).isFile()) continue;
    const text = readFileSync(module, "utf8");
    // Its own platform constants, and exported functions whose signature line reads one (a default `pinnedHost = rawAgeHost`).
    const platformWords = ["process\\.platform", ...[...text.matchAll(/^(?:export\s+)?(?:const|let)\s+(\w+)\s*(?::[^=]+)?=[^;]*?process\.platform/gm)].map(([, name]) => `\\b${name}\\b`)].join("|");
    for (const specifier of specifiers.split(",")) {
      const [name, local = name] = specifier.trim().replace(/^type\s+/, "").split(/\s+as\s+/);
      if (!name) continue;
      if (new RegExp(`^export\\s+(?:const|let)\\s+${name}\\s*(?::[^=]+)?=[^;]*?process\\.platform`, "m").test(text)
        || new RegExp(`^export\\s+(?:async\\s+)?function\\s+${name}\\b[^\\n]*(?:${platformWords})`, "m").test(text)) names.push(local);
    }
  }
  return names;
}

function importTable(table, root = ROOT) {
  let previous = new Map();
  try { previous = readLists(root).gate; } catch { /* first import */ }
  const gate = [];
  const extended = [];
  // The table may also tier Playwright, Worker and phone-app tests; those run in their own jobs.
  const vitest = new Set(vitestFiles(root));
  for (const line of readFileSync(table, "utf8").split("\n")) {
    const [path, decision = "", reason = ""] = line.split("\t");
    if (!path || !vitest.has(path) || line.startsWith("#")) continue;
    const kind = decision.trim().toUpperCase();
    if (kind === "GATE" || kind === "KEEP") {
      const oses = previous.get(path)?.osText ?? deriveOses(path, readFileSync(join(root, path), "utf8"));
      gate.push(`${path}\t${oses}\t${(reason || "named in the tier review").replace(/\s+/g, " ").trim()}`);
    } else {
      const note = kind === "EXTENDED" ? "extended"
        : kind === "NIGHTLY" ? "nightly (whole file: scale or perf; nightly.yml runs it, the extended job does not)"
        : kind === "MERGE" ? `merge (pending; runs here until merged into ${reason.split(" :: ")[0] || "its target"})`
        : `${kind.toLowerCase()} (pending review; runs here until then)`;
      extended.push(`${path}\t${note}`);
    }
  }
  const header = lines => lines.map(text => `# ${text}`).join("\n");
  writeFileSync(join(root, GATE), `${header([
    "GATE tests: they block CI and a release. One file per line: path <TAB> OSes <TAB> the user failure it prevents.",
    "OSes: all, or linux / mac / windows joined by + (only where the behaviour exists). Rule: docs/testing.md.",
  ])}\n${gate.sort().join("\n")}\n`);
  writeFileSync(join(root, EXTENDED), `${header([
    "EXTENDED tests: ci.yml runs them on Linux in the non-blocking \"extended\" job. Failures show, never block.",
    "One file per line: path <TAB> note.",
  ])}\n${extended.sort().join("\n")}\n`);
  console.log(`gate ${gate.length}, extended ${extended.length}`);
}

async function main(argv) {
  const [command, ...rest] = argv;
  const option = name => { const i = rest.indexOf(`--${name}`); return i >= 0 ? rest[i + 1] : undefined; };
  if (command === "check") {
    const result = await checkRepository();
    for (const problem of result.problems) console.error(`::error::${problem}`);
    if (result.problems.length) process.exit(1);
    for (const file of result.leftOut) console.log(`private-only, not in this tree: ${file} (${PRIVATE_ONLY})`);
    console.log(`ok: ${result.files} Vitest files; ${result.gate} gate, ${result.extended} extended; ${result.nodeFiles} Node files wired; ${result.leftOut.length} private-only left out`);
  } else if (command === "skipped") {
    const os = option("os");
    if (!OSES.includes(os)) fail("skipped needs --os linux|mac|windows");
    const reports = rest.flatMap((arg, i) => (arg === "--report" ? [rest[i + 1]] : []));
    const level = rest.includes("--error") ? "error" : "warning";
    if (!reports.length) console.log(`::${level}::no Vitest JSON report: cannot list the gate files whose tests all skipped on ${os}`);
    const listed = reports.flatMap(report => allSkippedGateFiles(JSON.parse(readFileSync(report, "utf8")), os)).sort();
    for (const file of listed) console.log(`::${level} file=${file}::every test in gate file ${file} reported skipped on ${os}, which ${GATE} lists it for: make it run there, list only the OSes it runs on, or name it in ${BY_DESIGN} with the reason`);
    console.log(`${listed.length} gate file(s) for ${os} reported every test skipped`);
    if (level === "error" && (listed.length || !reports.length)) process.exitCode = 1; // not exit(): a piped stdout keeps every line
  } else if (command === "run-node") {
    const files = expandNodeTests(rest.filter((arg, i) => arg !== "--shard" && rest[i - 1] !== "--shard"));
    const shard = option("shard");
    const args = ["--import", new URL("../server/testing/safe-wipe-preload.mjs", import.meta.url).href, "--test", "--test-concurrency=2", ...(shard ? [`--test-shard=${shard}`] : []), ...files];
    if (!files.length) fail("run-node matched no test files");
    const result = spawnSync(process.execPath, args, { cwd: ROOT, stdio: "inherit" });
    if (result.error) throw result.error;
    process.exit(result.status ?? 1);
  } else if (command === "list") {
    const tier = option("tier");
    if (!["gate", "extended", "nightly"].includes(tier)) fail("list needs --tier gate|extended|nightly");
    const os = option("os");
    if (os && !OSES.includes(os)) fail(`unknown --os ${os}`);
    const skip = rest.flatMap((arg, i) => (arg === "--skip" ? [rest[i + 1]] : []));
    const config = option("config");
    if (config && ![...configOwnedFiles().values()].flat().includes(config)) fail(`--config ${config} is not a root vitest.*.config.ts that names a test file`);
    const { files, collateral } = select({ tier, os, shard: option("shard"), skip, config, scope: option("scope"), plan: option("plan") });
    for (const file of files) console.log(file);
    for (const file of collateral) console.log(`--exclude\n${file}`);
  } else if (command === "import") {
    if (!rest[0]) fail("import needs a tier table");
    importTable(rest[0]);
  } else {
    fail("usage: check | skipped --os ... [--error] --report <json>... | list --tier gate|extended|nightly [--os ...] [--shard i/n] [--skip path] [--config vitest.<name>.config.ts] [--scope per-change] [--plan mac-full|windows|ubuntu] | run-node [--exclude path/glob] [--shard i/n] <globs> | import <tsv>");
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exit(1);
  }
}
