#!/usr/bin/env node
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Failures of one CI run against an older run, by test name: which are new, which are old, which are gone.
//
//   node scripts/release-red-compare.mjs <run> <older run> [--logs <dir>] [--json <file>]
//
// Reads GitHub through `gh`, writes nothing there. Each job log is fetched once and kept in --logs (default: a folder in the temp directory). Only a real job log is
// ever kept or read: when GitHub answers with an error (rate limit, missing log, outage) the job is listed as UNREAD, its
// failures are unknown rather than none, and the command exits 1. Run it again later; the good logs are not fetched again.
// Both must be runs of ci.yml. An empty job list or two jobs of one name stops it. A job that is missing, skipped, cut off or still running in either run is
// listed as NOT FINISHED, and the command exits 1: such a job proves nothing. A job that only the new run has is missing in the older one,
// so nothing says whether its failures are new.
// A red job whose log names no failed test, in either run, also exits 1: what failed in it is not known.
// Exit codes: 0 every job of both runs has a result, every log was read and every red job names its failures, 1 not so, 2 wrong use.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = "FerroxLabs/murage", WORKFLOW = ".github/workflows/ci.yml";
/** Skipped by every full run of ci.yml: it exists only for a scoped confirmation. */
const SCOPED_ONLY = "Scoped Ubuntu human confirmation";
/** Why this job proves nothing about its tests, or null when it ended green or red. */
const noResult = job => {
  if (!job.conclusion || (job.status !== undefined && job.status !== "completed")) return `no result (${job.status ?? "unknown"})`;
  if (job.conclusion === "success" || job.conclusion === "failure" || (job.conclusion === "skipped" && job.name === SCOPED_ONLY)) return null;
  return job.conclusion;
};

/** Why `text` is not a job log, or null when it is one. Every line of a GitHub job log starts with its UTC time. */
export function notALog(text) {
  const body = String(text ?? "").replace(/^\uFEFF/, "").trimStart();
  if (!body) return "empty answer";
  if (/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z(?: |$)/m.test(body.split("\n", 1)[0])) return null;
  const said = /"message"\s*:\s*"([^"]+)"/.exec(body)?.[1] ?? /<Code>([^<]+)<\/Code>/.exec(body)?.[1] ?? body.split("\n", 1)[0];
  return `not a job log: ${said.slice(0, 120)}`;
}

/** The names of the failed tests in a job log (Vitest, node:test and Playwright). */
export function failedTests(text) {
  const names = new Set();
  for (const raw of String(text).replace(/^\uFEFF/, "").replace(/\x1b\[[0-9;]*m/g, "").split(/\r?\n/)) {
    const line = raw.replace(/^\d{4}-\d\d-\d\dT\S+Z /, "");
    const match = /^\s*FAIL\s+(\S.*)/.exec(line) ?? /^\s+\d+\) (\[?.*\.(?:spec|test)\..*)/.exec(line) ??
      /^\s*✖ (.*) \([\d.]+ms\)/.exec(line) ?? /^\s*✘\s+\d+ (.*?) \([\d.]+m?s\)/.exec(line);
    if (match) names.add(match[1].replace(/\s*─+$/, "").trim().slice(0, 300));
  }
  return names;
}

const gh = args => {
  const { status, stdout, stderr, error } = spawnSync("gh", ["api", ...args], { encoding: "utf8", maxBuffer: 1 << 30 });
  return { ok: !error && status === 0, text: stdout ?? "", why: String(error?.message ?? stderr ?? "").trim().split("\n")[0] };
};

/** One job's log: { text } or { unread: why }. `api` is replaced in tests. */
export function readLog(job, dir, api = gh) {
  const file = join(dir, `${job.id}.log`);
  // A file left by an earlier tool may hold an error page, so a kept file is checked like a fresh answer.
  if (existsSync(file)) { const text = readFileSync(file, "utf8"); if (!notALog(text)) return { text }; }
  const answer = api([`repos/${REPO}/actions/jobs/${job.id}/logs`]);
  const problem = answer.ok ? notALog(answer.text) : answer.why || notALog(answer.text) || "gh failed";
  if (problem) return { unread: problem };
  mkdirSync(dir, { recursive: true });
  writeFileSync(`${file}.part`, answer.text);
  renameSync(`${file}.part`, file);
  return { text: answer.text };
}

/** { status, jobs: Map(name -> job) } of one run. */
export function readJobs(run, api = gh) {
  const record = api([`repos/${REPO}/actions/runs/${run}`]);
  let status, path;
  try { ({ status, path } = JSON.parse(record.text)); } catch { /* below */ }
  if (!record.ok || typeof status !== "string") throw new Error(`cannot read run ${run}: ${record.why || "unexpected answer"}`);
  if (String(path).split("@")[0] !== WORKFLOW) throw new Error(`run ${run} is of ${path ?? "an unnamed workflow"}, not of ${WORKFLOW}`);
  const answer = api(["--paginate", "--slurp", `repos/${REPO}/actions/runs/${run}/jobs?per_page=100`]);
  let pages;
  try { pages = JSON.parse(answer.text); } catch { /* below */ }
  if (!answer.ok || !Array.isArray(pages) || !pages.length || !pages.every(page => Array.isArray(page?.jobs))) throw new Error(`cannot read the jobs of run ${run}: ${answer.why || "unexpected answer"}`);
  const jobs = pages.flatMap(page => page.jobs);
  if (jobs.length !== pages[0].total_count) throw new Error(`run ${run}: read ${jobs.length} of ${pages[0].total_count} jobs`);
  if (!jobs.length) throw new Error(`run ${run} lists no job, so it proves nothing`);
  const byName = new Map();
  for (const job of jobs) {
    if (byName.has(job.name)) throw new Error(`run ${run} lists "${job.name}" more than once`);
    byName.set(job.name, job);
  }
  return { status, jobs: byName };
}

/** Ended red or cut off: its log may name failures. */
const red = job => Boolean(job?.conclusion) && !["success", "skipped", "neutral"].includes(job.conclusion);

/** { sha, olderSha: the commit of each run (null when its jobs disagree), jobs: every job that is red in either run, [{ name, conclusion, before, fresh, old, gone, noName }],
 * unread: [{ run, job, why }], unfinished: [{ run, job, why }] } */
export function compareRuns(run, older, dir, api = gh) {
  const newer = readJobs(run, api), old = readJobs(older, api), now = newer.jobs, before = old.jobs;
  const commit = jobs => { const shas = [...new Set([...jobs.values()].map(job => job.head_sha))]; return shas.length === 1 ? shas[0] ?? null : null; };
  const result = { run, older, sha: commit(now), olderSha: commit(before), jobs: [], unread: [], unfinished: [] };
  for (const [id, { status, jobs }] of [[run, newer], [older, old]]) {
    if (status !== "completed") result.unfinished.push({ run: id, job: "all jobs", why: `the run is ${status}` });
    for (const job of jobs.values()) { const why = noResult(job); if (why) result.unfinished.push({ run: id, job: job.name, why }); }
  }
  for (const [id, jobs, other, has] of [[run, now, older, before], [older, before, run, now]]) {
    for (const name of has.keys()) if (!jobs.has(name) && name !== SCOPED_ONLY) result.unfinished.push({ run: id, job: name, why: `missing, run ${other} has it` });
  }
  for (const [name, job] of [...now].sort(([a], [b]) => a < b ? -1 : 1)) {
    const was = before.get(name);
    // Green now and red before counts too: its failures are gone.
    if (!red(job) && !(job.conclusion === "success" && red(was))) continue;
    const row = { name, conclusion: job.conclusion, before: was?.conclusion ?? null, fresh: [], old: [], gone: [], noName: false };
    const log = red(job) ? readLog(job, dir, api) : { text: "" };
    if (log.unread) { result.unread.push({ run, job: name, why: log.unread }); result.jobs.push({ ...row, unread: true }); continue; }
    const names = failedTests(log.text);
    let earlier = new Set();
    if (red(was)) {
      const oldLog = readLog(was, dir, api);
      // Without the older log no failure may be called new or old.
      if (oldLog.unread) { result.unread.push({ run: older, job: name, why: oldLog.unread }); result.jobs.push({ ...row, unread: true, names: [...names].sort() }); continue; }
      earlier = failedTests(oldLog.text);
    }
    row.fresh = [...names].filter(test => !earlier.has(test)).sort();
    row.old = [...names].filter(test => earlier.has(test)).sort();
    row.gone = [...earlier].filter(test => !names.has(test)).sort();
    // Failed or cut off before it named a test, in either run: new, old and gone are then not known, a person has to look.
    row.noName = (red(job) && !names.size) || (red(was) && !earlier.size);
    result.jobs.push(row);
  }
  return result;
}

export function printComparison(result) {
  const lines = [];
  for (const job of result.jobs) {
    if (job.unread) { lines.push(`${job.name}: ${job.conclusion}, UNREAD, failures unknown`); continue; }
    lines.push(`${job.name}: ${job.conclusion}, was ${job.before ?? "not there"} | new ${job.fresh.length}, old ${job.old.length}, gone ${job.gone.length}${job.noName ? " | NO TEST NAMED, look at the log" : ""}`);
    for (const test of job.fresh) lines.push(`    NEW ${test}`);
    for (const test of job.gone) lines.push(`    GONE ${test}`);
  }
  for (const { run, job, why } of result.unread) lines.push(`UNREAD run ${run}, ${job}: ${why}`);
  for (const { run, job, why } of result.unfinished) lines.push(`NOT FINISHED ${job} (run ${run}: ${why})`);
  const sum = key => result.jobs.reduce((total, job) => total + job[key].length, 0);
  lines.push(`red jobs ${result.jobs.filter(red).length}, new failures ${sum("fresh")}, old ${sum("old")}, gone ${sum("gone")}, unread logs ${result.unread.length}, unfinished jobs ${result.unfinished.length}`);
  return lines.join("\n");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const option = name => { const at = args.indexOf(name); return at < 0 ? undefined : args.splice(at, 2)[1]; };
  const logs = option("--logs") ?? join(tmpdir(), "murage-release-logs"), json = option("--json");
  if (args.length !== 2 || args[0] === args[1] || !args.every(run => /^[1-9]\d*$/.test(run))) {
    console.error("usage: node scripts/release-red-compare.mjs <run> <older run> [--logs <dir>] [--json <file>]");
    process.exit(2);
  }
  try {
    const result = compareRuns(...args, logs);
    if (json) writeFileSync(json, `${JSON.stringify(result, null, 2)}\n`);
    console.log(printComparison(result));
    if (result.unread.length || result.unfinished.length || result.jobs.some(job => job.noName)) { console.error("NOT COMPLETE: the counts above leave out what is listed as unread, not finished or without a test name"); process.exit(1); }
  } catch (error) { console.error(`STOP: ${error.message}`); process.exit(1); }
}
