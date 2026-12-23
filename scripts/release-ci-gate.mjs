#!/usr/bin/env node
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A release must not be cut from a commit the CI workflow never passed
// (0.1.62 audit C8). The prepare job runs this against the pinned SHA:
//
//   SHA=<40 hex> GH_TOKEN=... GITHUB_REPOSITORY=owner/repo node scripts/release-ci-gate.mjs
//
// It lists the CI workflow's runs for that exact commit through `gh api` and
// exits 0 only when the newest run's latest attempt concluded `success` and the
// newest run that tested the whole matrix passed every job: its required
// completion job ran and every job that job needs appears green. ci.yml skips
// that job on a scoped dispatch (windows_only, vitest_file, human_files), so a
// scoped green confirms a fix but never proves a commit, and a full run cut
// short refuses instead of falling back to an older one. A `gh run rerun
// --failed` counts: GitHub keeps one entry per run, and the jobs of its newest
// attempt carry the jobs the rerun left alone. A merge to main starts CI and
// Release together, so any run that is still queued or in progress is waited for
// (bounded); no run at all is given a short grace period to appear, then
// refused. Cancelled, skipped, failed and timed-out all refuse.
//
// One narrow exception: a reviewed, approved waiver (docs/releases/ci-waiver-template.md).
// CI_WAIVER names a waiver file; it is honoured only on a workflow_dispatch run,
// only when the file is committed in the pinned commit, names that commit and
// the exact full CI run that failed for it, states "Critical: 0", lists the reviewed
// failure classes and carries an approval line. Anything else stays strict.
//
// The latest nightly (nightly.yml: the tests over 60 s on all three OSes and
// the wall-clock budget tests on the Hetzner perf job, tagged out of CI's
// shards in vite.config.ts) must be green too: its newest completed run must
// have concluded success, on the pinned commit or one of its ancestors, and be
// no older than NIGHTLY_MAX_AGE_HOURS (72). No waiver covers it. The release
// builds run beside CI, so both checks wait (CI_WAIT_MINUTES, default 240) for
// a still-running CI or nightly run on the pinned commit to complete.
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

/** The job that proves a run tested everything. ci.yml skips it on a scoped dispatch. */
export const REQUIRED_JOB = "required CI completion";
const CUSTODY_JOB = "repository custody";

/** ci.yml's Vitest shards per OS (macOS: the Mac-specific set, MAIN-RULING r202; the full Mac Vitest gate is mac-full.yml, counted by MAIN on the
 * release candidate). release-ci-gate-full-run.test.mjs holds these lists to ci.yml itself. */
export const VITEST_SHARDS = { "macos-latest": 2, "ubuntu-24.04": 10, "windows-latest": 60 };

// Logical matrix names match required.needs inventory; Actions reports one job
// per OS. Aggregate all members so none can be absent, skipped or red.
const MATRIX_JOBS = {
  "wipe proof (${{ matrix.os }})": Object.keys(VITEST_SHARDS).map(os => `wipe proof (${os})`),
  // H05: the first run at the reported Mac window and the default one
  "first-run layout ${{ matrix.viewport }} (Ubuntu)": ["1288x810", "1440x900"].map(size => `first-run layout ${size} (Ubuntu)`),
};

/** Every job (or complete matrix) REQUIRED_JOB needs must be green. */
export const FULL_RUN_JOBS = [
  CUSTODY_JOB,
  ...Object.keys(VITEST_SHARDS).map(os => `quality gates (${os})`),
  ...Object.entries(VITEST_SHARDS).flatMap(([os, shards]) => Array.from({ length: shards }, (_, i) => `Vitest shard ${i + 1}/${shards} (${os})`)),
  ...Array.from({ length: 6 }, (_, i) => `human specs ${i + 1}/6 (Ubuntu)`),
  "Signal Windows storage qualification (elevated)",
  "S4 power block (Linux arm64)",
  "control-plane check + workerd tests + dry run",
  "push-relay tests (isolated SQLite fixtures)",
  "phone app shell contracts (Ubuntu)",
  "package + smoke (Ubuntu 24.04 x64)",
  "OpenCode 1.19.6 engine gate (Ubuntu)",
  "H100 downgrade gate v1.0.25 (Ubuntu)",
  ...Object.keys(MATRIX_JOBS),
];

/** Whether a run with its required job skipped shows the mark of a scoped dispatch. A full run cut short shows none. */
function looksScoped(list) {
  if (list.some(job => String(job?.name).startsWith("Scoped Vitest confirmation"))) return true;
  if (list.some(job => job?.name === "Scoped Ubuntu human confirmation" && job.conclusion !== "skipped")) return true;
  const quality = list.map(job => /^quality gates \((.+)\)$/.exec(String(job?.name))?.[1]).filter(os => os in VITEST_SHARDS);
  return quality.length === 1 && quality[0] === "windows-latest"; // windows_only
}

function custodyPassed(jobs) {
  const custody = jobs.filter(job => job?.name === CUSTODY_JOB);
  return custody.length === 1 && custody[0].conclusion === "success";
}

/**
 * What a run's jobs (its newest attempt) prove:
 * - "full": the required job and every job in FULL_RUN_JOBS ran and passed.
 * - "red": the required job ran and did not pass, so this was a full run that failed. `ranAll` says every needed job
 *   really ran; one a failure skipped has no result, so no waiver can stand in for it.
 * - "scoped": the required job was skipped on a dispatch that shows it was scoped. It proves nothing and hides nothing.
 * - "incomplete": anything else, such as a full run cut short. It proves nothing, and older evidence cannot replace it.
 */
export function judgeRun(jobs) {
  const list = Array.isArray(jobs) ? jobs : [];
  const required = list.find(job => job?.name === REQUIRED_JOB);
  if (!required) return { proof: "incomplete", reason: `it has no "${REQUIRED_JOB}" job` };
  if (required.conclusion === "skipped") {
    if (looksScoped(list)) return { proof: "scoped", reason: `its "${REQUIRED_JOB}" job was skipped, so it was a scoped run` };
    return { proof: "incomplete", reason: `its "${REQUIRED_JOB}" job was skipped and it does not show a scoped dispatch` };
  }
  if (!custodyPassed(list)) return { proof: "incomplete", reason: `its "${CUSTODY_JOB}" job did not pass` };
  const conclusionOf = name => {
    const direct = list.find(job => job?.name === name);
    if (direct) return direct.conclusion;
    const members = MATRIX_JOBS[name];
    if (!members) return undefined;
    const outcomes = members.map(member => list.find(job => job?.name === member)?.conclusion);
    if (outcomes.every(outcome => outcome === "success")) return "success";
    const absent = outcomes.findIndex(outcome => ["skipped", null, undefined].includes(outcome));
    return absent >= 0 ? outcomes[absent] : "failure";
  };
  if (required.conclusion !== "success") {
    const ranAll = FULL_RUN_JOBS.every(name => !["skipped", null, undefined].includes(conclusionOf(name)));
    return { proof: "red", ranAll, reason: `its "${REQUIRED_JOB}" job ended ${required.conclusion ?? "without a result"}` };
  }
  const missing = FULL_RUN_JOBS.filter(name => conclusionOf(name) !== "success");
  if (missing.length) return { proof: "incomplete", reason: `${missing.length} required jobs did not pass, first "${missing[0]}"` };
  return { proof: "full", reason: "every required job passed" };
}

/** This commit's runs, latest attempt first. A rerun restarts its run, so it counts from when that attempt started. */
function runsNewestFirst(runs, sha) {
  const started = run => Date.parse(run.run_started_at ?? run.created_at ?? 0) || 0;
  const mine = (Array.isArray(runs) ? runs : []).filter(run => run?.head_sha === sha);
  return [...mine].sort((a, b) => (started(b) - started(a)) || (Number(b.run_attempt ?? 1) - Number(a.run_attempt ?? 1)));
}

/**
 * What the runs for `sha` say: pass, fail, wait (still running) or none. `jobsFor(run)` gives a run's jobs (newest
 * attempt); without it nothing can pass. A pass needs the newest run green and the newest run that tested everything
 * green and complete; only runs that show they were scoped are looked past. `waivable` marks a failure a waiver may
 * cover: only a full run that went red with every needed job run.
 */
export function ciVerdict(runs, sha, { jobsFor } = {}) {
  const mine = runsNewestFirst(runs, sha);
  if (!mine.length) return { state: "none", reason: `no CI run found for ${sha}` };
  const live = mine.find(run => run.status !== "completed");
  if (live) return { state: "wait", reason: `CI is ${live.status ?? "not finished"} for ${sha}` };
  const judge = run => judgeRun(jobsFor ? jobsFor(run) : []);
  const refused = (run, judged) => {
    if (judged.proof === "full" || (judged.proof === "red" && judged.ranAll)) return { state: "fail", run, waivable: true, reason: `CI concluded ${run.conclusion ?? "without a result"} for ${sha}` };
    return { state: "fail", run, reason: `CI run ${run.id ?? "?"} concluded ${run.conclusion ?? "without a result"} for ${sha} and ${judged.reason}; run the full CI on this commit` };
  };
  const [newest] = mine;
  if (newest.conclusion !== "success") return refused(newest, judge(newest));
  let scoped = "";
  for (const run of mine) {
    const judged = judge(run);
    if (judged.proof === "scoped") { scoped ||= `run ${run.id ?? "?"}: ${judged.reason}`; continue; }
    if (judged.proof === "full" && run.conclusion === "success") return { state: "pass", reason: `CI run ${run.id ?? "?"} (attempt ${run.run_attempt ?? 1}) passed every required job for ${sha}` };
    return refused(run, judged);
  }
  return { state: "fail", reason: `no complete full CI run for ${sha} (${scoped}); run the full CI on this commit` };
}

/** Exact-SHA engine evidence is independent of the ancestor-compatible slow nightly. */
export const REAL_ENGINES = ["claude", "codex", "gemini", "fuigo", "opencode"];
// MAIN-RULING R13E: no typed waiver. A stage-only run (publish=false) may build the RC with no runner verdict: its staged
// packages are what the canaries test, and publishing needs their five receipts (release-canary/real-engine-receipts.mjs).
export function realEngineVerdict(runs, sha, { jobsFor, now = Date.now(), publish = true } = {}) {
  const mine = runsNewestFirst(runs, sha);
  const stageOnly = publish === false;
  const deferred = { state: "deferred", reason: `REAL-ENGINE: NOT-RUN on a runner for RC ${sha}; stage-only, so publishing needs the five canary receipts on its staged packages` };
  if (!mine.length && stageOnly) return deferred;
  if (!mine.length) return { state: "none", reason: `REAL-ENGINE: NOT-RUN (no verdict for RC ${sha})` };
  if (mine.some(run => run.status !== "completed")) return { state: "wait", reason: `real-engine nightly for ${sha} is still running` };
  const run = mine[0], jobs = jobsFor?.(run);
  if (stageOnly && Array.isArray(jobs) &&
      jobs.every(job => !job.name.startsWith("real-engine (") || job.conclusion === "skipped")) return deferred;
  for (const engine of REAL_ENGINES) {
    const job = jobs?.find(job => job.name === `real-engine (${engine})`);
    const age = now - Date.parse(job?.completed_at);
    if (job?.conclusion !== "success" || !job.steps?.some(step => step.name === "Real-engine verdict" && step.conclusion === "success"))
      return { state: "fail", run, reason: `REAL-ENGINE: NOT-PASSED (${engine}: ${job?.conclusion ?? "NOT-RUN"}; explicit verdict required)` };
    if (!Number.isFinite(age) || age < 0 || age > 72 * 3_600_000)
      return { state: "fail", run, reason: `real-engine ${engine} verdict is invalid or older than 72 h for ${sha}` };
  }
  return { state: "pass", run, reason: `all five real engines passed on RC ${sha} within 72 h` };
}

/** Only the new engine jobs may be waived; preserve every other nightly failure. */
export function slowNightlyRun(run, jobs) {
  if (!jobs.some(job => job.name.startsWith("real-engine ("))) return run;
  const independent = jobs.filter(job => !job.name.startsWith("real-engine (") && job.name !== "package for real engines (RC SHA)");
  const passed = independent.some(job => job.name === "nightly" && job.conclusion === "success") &&
    independent.every(job => job.conclusion === "success");
  return { ...run, conclusion: passed ? "success" : "failure" };
}

/**
 * What the newest completed nightly run says about releasing `sha`.
 * `ancestor(runSha)` answers whether that run's commit is `sha` or one of its ancestors.
 */
export function nightlyVerdict(runs, sha, { ancestor, now = Date.now(), maxAgeHours = 72 } = {}) {
  const done = (Array.isArray(runs) ? runs : []).filter(run => run?.status === "completed");
  const newest = [...done].sort((a, b) => Date.parse(b.created_at ?? 0) - Date.parse(a.created_at ?? 0))[0];
  if (!newest) return { ok: false, reason: "no completed nightly run found" };
  const where = `nightly run ${newest.id ?? "?"} on ${newest.head_sha ?? "?"}`;
  if (newest.conclusion !== "success") return { ok: false, run: newest, reason: `the latest ${where} concluded ${newest.conclusion ?? "without a result"}` };
  if (newest.head_sha !== sha && !(ancestor && ancestor(newest.head_sha))) return { ok: false, run: newest, reason: `the latest ${where} is not ${sha} or one of its ancestors` };
  const ageHours = (now - Date.parse(newest.created_at ?? 0)) / 3_600_000;
  if (!(ageHours <= maxAgeHours)) return { ok: false, run: newest, reason: `the latest ${where} is ${Math.round(ageHours)} h old (limit ${maxAgeHours} h)` };
  return { ok: true, run: newest, reason: `the latest ${where} concluded success` };
}

/**
 * Whether a nightly run for exactly `sha` has not completed yet. The gate waits
 * for it (its verdict is the one that matters for this commit) instead of
 * judging an older completed run.
 */
export function nightlyPending(runs, sha) {
  return (Array.isArray(runs) ? runs : []).some(run => run?.head_sha === sha && run.status !== "completed");
}

/**
 * A nightly verdict worth polling again: nothing completed yet, not on this
 * history, or too old (someone can still dispatch a fresh nightly while the
 * builds run). A completed red run is final and never retried.
 */
export function nightlyRetryable(verdict) {
  return !verdict.ok && (!verdict.run || verdict.run.conclusion === "success");
}

/** Files whose change makes an older native-addon-msvc run stale (they match the workflow's own path filter). */
export const NATIVE_ADDON_PATHS = [
  "native", "scripts/build-engine-exclusion.mjs", "scripts/build-fuigo-probe.mjs", "scripts/windows-native-imports.mjs",
  "electron/windows-native.mjs", "electron/backup-windows-acl*.mjs", "electron/backup-remote-*.mjs", "shared/windows-sddl.mjs",
  ".github/workflows/native-addon-msvc.yml",
];

/**
 * The real-Windows owner-only ACL tests (native-addon-msvc.yml, MURAGE_REQUIRE_WINDOWS_NATIVE=1) run only when
 * their files change, so CI never sees them. A release needs the newest completed run on this history green, built
 * from a workflow that really runs those tests, with none of the watched files changed since it ran.
 * `ancestor(runSha)`: that commit is `sha` or an ancestor. `stale(runSha)`: a watched file differs between it and `sha`.
 * `runsAcl(runSha)`: the workflow at that commit sets MURAGE_REQUIRE_WINDOWS_NATIVE.
 */
export function nativeAddonVerdict(runs, sha, { ancestor, stale, runsAcl } = {}) {
  const mine = (Array.isArray(runs) ? runs : []).filter(run => run?.status === "completed" && run.head_sha && (run.head_sha === sha || (ancestor && ancestor(run.head_sha))));
  const newest = [...mine].sort((a, b) => Date.parse(b.created_at ?? 0) - Date.parse(a.created_at ?? 0))[0];
  if (!newest) return { ok: false, reason: `no completed native-addon-msvc run on ${sha} or its ancestors (dispatch native-addon-msvc.yml on the release commit)` };
  const where = `native-addon-msvc run ${newest.id ?? "?"} on ${newest.head_sha}`;
  if (newest.conclusion !== "success") return { ok: false, run: newest, reason: `the latest ${where} concluded ${newest.conclusion ?? "without a result"}` };
  if (!(runsAcl && runsAcl(newest.head_sha))) return { ok: false, run: newest, reason: `the workflow in ${where} does not run the ACL tests with MURAGE_REQUIRE_WINDOWS_NATIVE=1` };
  if (newest.head_sha !== sha && (!stale || stale(newest.head_sha))) return { ok: false, run: newest, reason: `files the ACL tests cover changed between ${where} and ${sha}` };
  return { ok: true, run: newest, reason: `the latest ${where} concluded success with the ACL tests required` };
}

// Who may sign a waiver. Sean approves every release exception.
const APPROVER = /^Sean(\s+Donahoe)?$/i;
const SAFE_PATH = /^(?!\/)(?!.*(^|\/)\.\.(\/|$))[A-Za-z0-9._/-]+$/;

function single(text, pattern, label) {
  const hits = [...text.matchAll(pattern)];
  if (hits.length !== 1) throw new Error(hits.length ? `waiver has ${hits.length} "${label}" lines; it must have exactly one` : `waiver has no "${label}" line`);
  return hits[0];
}

/**
 * Reads a waiver file (format in docs/releases/ci-waiver-template.md). Every
 * key line starts at column 0 and appears once; anything else is free prose.
 */
export function parseWaiver(text) {
  const body = String(text ?? "").replace(/\r\n/g, "\n");
  const commit = single(body, /^Commit:[ \t]*(\S*)[ \t]*$/gm, "Commit:")[1];
  const runId = single(body, /^CI run:[ \t]*(\S*)[ \t]*$/gm, "CI run:")[1];
  const critical = single(body, /^Critical:[ \t]*(\S*)[ \t]*$/gm, "Critical:")[1];
  const approval = single(body, /^Approved-by:[ \t]*(.*?)[ \t]*$/gm, "Approved-by:")[1];
  const heading = single(body, /^Reviewed failure classes:[ \t]*$/gm, "Reviewed failure classes:");
  const classes = [];
  for (const line of body.slice(heading.index + heading[0].length).split("\n").slice(1)) {
    const item = /^- +(\S.*?)\s*$/.exec(line);
    if (!item) break;
    classes.push(item[1]);
  }
  const signed = /^([A-Za-z][A-Za-z .'-]*?) on (\d{4}-\d{2}-\d{2})$/.exec(approval);
  // Each class names the test files it covers in backticks; those names are what the gate checks CI's reds against.
  const classTests = classes.map(item => [...item.matchAll(TEST_FILE_IN_CLASS)].map(match => match[1]));
  return { commit, runId, critical, classes, classTests, tests: [...new Set(classTests.flat())], approver: signed?.[1] ?? null, date: signed?.[2] ?? null, approval };
}

const TEST_FILE_IN_CLASS = /`([A-Za-z0-9._/-]+\.test\.[cm]?[jt]sx?)`/g;
const TEST_FILE = /^[A-Za-z0-9._/-]+\.test\.[cm]?[jt]sx?$/;

/**
 * The failing test files a CI job log names: vitest's "FAIL  <file> > <test>" lines (and "FAIL  <file>" for a file that
 * failed as a whole). ANSI colour and the Actions timestamp prefix are stripped first.
 */
export function failedTestsInLog(log) {
  const files = new Set();
  for (const raw of String(log ?? "").replace(/\r\n/g, "\n").split("\n")) {
    const line = raw.replace(/\x1b\[[0-9;]*m/g, "").replace(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z ?/, "");
    const hit = /^\s*FAIL\s+(\S+)(?:\s|$)/.exec(line);
    if (hit && TEST_FILE.test(hit[1])) files.add(hit[1]);
  }
  return [...files];
}

/**
 * Whether every red in the waived CI run lies inside the waiver's named classes. `jobs` are the run's jobs (newest attempt)
 * as [{ name, conclusion, failedTests }] where failedTests is what failedTestsInLog read from that job's log. A job marked
 * non-blocking in its name, and the aggregate job that only reports the others, are not judged. Any other job that did not
 * succeed must have failed on tests, every one of them named by a class: a job that failed with no test named (a build,
 * install or setup failure, a cancel, a timeout) or on a test no class names refuses the waiver.
 */
export function failuresVerdict({ waiver, jobs, aggregateJob = REQUIRED_JOB }) {
  if (!custodyPassed(jobs ?? [])) return { ok: false, reason: `the "${CUSTODY_JOB}" job did not pass` };
  const waived = new Set(waiver.tests ?? []);
  const outside = [];
  for (const job of jobs ?? []) {
    if (["success", "skipped", "neutral"].includes(job.conclusion)) continue;
    if (/non-blocking/i.test(String(job.name)) || job.name === aggregateJob) continue;
    const failed = job.failedTests ?? [];
    if (job.conclusion !== "failure" || failed.length === 0) {
      return { ok: false, reason: `job "${job.name}" ended ${job.conclusion ?? "without a result"} with no failing test named in its log; only named test failures can be waived` };
    }
    for (const file of failed) if (!waived.has(file)) outside.push(`${file} (${job.name})`);
  }
  if (outside.length) return { ok: false, reason: `CI failed outside the waiver's classes: ${outside.join(", ")}` };
  return { ok: true, reason: `every failing test in the run is named by a waiver class` };
}

function realDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value ?? "")) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/**
 * Whether a waiver lets a red CI through. `ok` is true only when every rule
 * holds; the reason names the first rule that did not.
 */
export function waiverVerdict({ eventName, waiverPath, waiverText, sha, runs, jobsFor }) {
  const refuse = reason => ({ ok: false, reason });
  if (!waiverPath) return refuse("no waiver given; CI must pass");
  if (eventName !== "workflow_dispatch") return refuse(`a ${eventName || "non-dispatch"} run can never waive CI`);
  if (!SAFE_PATH.test(waiverPath)) return refuse(`waiver path ${JSON.stringify(waiverPath)} is not a plain repository path`);
  if (waiverText == null) return refuse(`waiver ${waiverPath} is not in the dispatch commit`);
  let waiver;
  try { waiver = parseWaiver(waiverText); } catch (error) { return refuse(error.message); }
  if (waiver.commit !== sha) return refuse(`waiver names commit ${waiver.commit || "(none)"}, not the pinned ${sha}`);
  if (!/^[1-9]\d*$/.test(waiver.runId)) return refuse(`waiver CI run ${JSON.stringify(waiver.runId)} is not a run id`);
  const verdict = ciVerdict(runs, sha, { jobsFor });
  if (verdict.state !== "fail" || !verdict.waivable) return refuse(`CI for ${sha} is not a completed failure of a full run (${verdict.reason}); nothing to waive`);
  if (String(verdict.run.id) !== waiver.runId) return refuse(`waiver names CI run ${waiver.runId}, but the CI run that decided ${sha} is ${verdict.run.id}`);
  if (waiver.critical !== "0") return refuse(`waiver states Critical: ${waiver.critical || "(blank)"}; only Critical: 0 can be waived`);
  if (waiver.classes.length === 0) return refuse("waiver lists no reviewed failure classes");
  const unnamed = waiver.classes.filter((_, index) => waiver.classTests[index].length === 0);
  if (unnamed.length) return refuse(`waiver class ${JSON.stringify(unnamed[0])} names no test file; name each covered test file in backticks`);
  if (!waiver.approver || !waiver.date) return refuse(`approval line ${JSON.stringify(waiver.approval)} must read "Approved-by: <name> on YYYY-MM-DD"`);
  if (!APPROVER.test(waiver.approver)) return refuse(`waiver approved by ${waiver.approver}; only Sean can approve a CI waiver`);
  if (!realDate(waiver.date)) return refuse(`approval date ${waiver.date} is not a real date`);
  return {
    ok: true,
    reason: `CI run ${waiver.runId} for ${sha} waived by ${waiverPath} (approved by ${waiver.approver} on ${waiver.date}; ${waiver.classes.length} reviewed failure classes)`,
    waiver: { ...waiver, path: waiverPath, run: verdict.run, sha256: createHash("sha256").update(String(waiverText)).digest("hex") },
  };
}

function listRuns({ repository, workflow, sha }, run = spawnSync) {
  const result = run("gh", ["api", `repos/${repository}/actions/workflows/${workflow}/runs?head_sha=${sha}&per_page=50`, "--jq", ".workflow_runs"], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`gh api failed: ${(result.stderr || result.stdout).trim()}`);
  return JSON.parse(result.stdout || "[]");
}

/** The jobs of a run's newest attempt. A rerun of failed jobs lists every job here, the ones it left alone included. */
function listAttemptJobs({ repository, run }, execute = spawnSync) {
  const attempt = Number(run.run_attempt) > 0 ? Number(run.run_attempt) : 1;
  const result = execute("gh", ["api", "--paginate", `repos/${repository}/actions/runs/${run.id}/attempts/${attempt}/jobs?per_page=100`, "--jq", ".jobs[]"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`gh api failed: ${(result.stderr || result.stdout).trim()}`);
  return String(result.stdout).split("\n").filter(Boolean).map(line => JSON.parse(line));
}

/** Use the same exact-commit CI evidence that qualifies staging, including a run eligible for a test waiver. */
export function requireRepositoryCustody({ repository, sha }, run) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository ?? "") || !/^[a-f0-9]{40}$/.test(sha ?? "")) {
    throw new Error("repository custody requires the source repository and full release commit SHA");
  }
  let verdict;
  try {
    const runs = listRuns({ repository, workflow: "ci.yml", sha }, run);
    verdict = ciVerdict(runs, sha, { jobsFor: candidate => listAttemptJobs({ repository, run: candidate }, run) });
  } catch {
    throw new Error("could not verify repository custody for the release commit; refusing to publish");
  }
  if (verdict.state !== "pass" && !verdict.waivable) {
    throw new Error("repository custody requires a successful job in the deciding CI run for the release commit; refusing to publish");
  }
}

/** The jobs of a run's newest attempt, each with the failing test files its log names (logs only for jobs that did not succeed). */
function listRunJobs({ repository, run }) {
  return listAttemptJobs({ repository, run }).map(job => {
    if (["success", "skipped", "neutral"].includes(job.conclusion)) return { name: job.name, conclusion: job.conclusion, failedTests: [] };
    const log = spawnSync("gh", ["api", `repos/${repository}/actions/jobs/${job.id}/logs`], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
    if (log.status !== 0) throw new Error(`could not read the log of job "${job.name}": ${(log.stderr || log.stdout).trim()}`);
    return { name: job.name, conclusion: job.conclusion, failedTests: failedTestsInLog(log.stdout) };
  });
}

function listNightlyRuns({ repository, workflow, sha }) {
  const result = spawnSync("gh", ["api", `repos/${repository}/actions/workflows/${workflow}/runs?per_page=30${sha ? `&head_sha=${sha}` : ""}`, "--jq", ".workflow_runs"], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`gh api failed: ${(result.stderr || result.stdout).trim()}`);
  return JSON.parse(result.stdout || "[]");
}

/** The waiver as committed in `ref` (not the working tree), or null when it is not there. */
function readCommitted(ref, file) {
  const result = spawnSync("git", ["show", `${ref}:${file}`], { encoding: "utf8" });
  return result.status === 0 ? result.stdout : null;
}

/** True when `sha` is `ref` or one of its ancestors. */
function isAncestor(sha, ref) {
  return spawnSync("git", ["merge-base", "--is-ancestor", sha, ref]).status === 0;
}

/** True when a watched native-addon file differs between `from` and `to`. Fails closed (true) if git cannot tell. */
function nativeFilesChanged(from, to) {
  const result = spawnSync("git", ["diff", "--quiet", from, to, "--", ...NATIVE_ADDON_PATHS]);
  return result.status !== 0;
}

function record(lines, outputs) {
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join("\n") + "\n");
  if (process.env.GITHUB_OUTPUT && Object.keys(outputs).length) appendFileSync(process.env.GITHUB_OUTPUT, Object.entries(outputs).map(([key, value]) => `${key}=${value}`).join("\n") + "\n");
}

async function main() {
  const sha = String(process.env.SHA ?? "");
  const repository = process.env.GITHUB_REPOSITORY;
  const workflow = process.env.CI_WORKFLOW || "ci.yml";
  const waiverPath = String(process.env.CI_WAIVER ?? "").trim();
  const eventName = process.env.GITHUB_EVENT_NAME ?? "";
  if (!/^[0-9a-f]{40}$/.test(sha) || !repository) {
    console.error("::error::release-ci-gate needs SHA (40 hex) and GITHUB_REPOSITORY");
    process.exit(2);
  }
  if (waiverPath && eventName !== "workflow_dispatch") {
    console.error(`::error::a ${eventName || "non-dispatch"} run can never waive CI; refusing`);
    process.exit(1);
  }
  const nightlyWorkflow = process.env.NIGHTLY_WORKFLOW || "nightly.yml";
  const waitMs = Number(process.env.CI_WAIT_MINUTES ?? 240) * 60_000;
  const graceMs = Number(process.env.CI_GRACE_MINUTES ?? 10) * 60_000;
  const started = Date.now();
  const judgeNightly = () => {
    let nightlyRuns = listNightlyRuns({ repository, workflow: nightlyWorkflow });
    const newest = nightlyRuns.filter(run => run.status === "completed")
      .sort((a, b) => Date.parse(b.created_at ?? 0) - Date.parse(a.created_at ?? 0))[0];
    if (newest) {
      const slow = slowNightlyRun(newest, listAttemptJobs({ repository, run: newest }));
      nightlyRuns = nightlyRuns.map(run => run.id === newest.id ? slow : run);
    }
    return {
      nightlyRuns,
      pending: nightlyPending(nightlyRuns, sha),
      nightly: nightlyVerdict(nightlyRuns, sha, {
        ancestor: runSha => /^[0-9a-f]{40}$/.test(String(runSha)) && isAncestor(runSha, sha),
        maxAgeHours: Number(process.env.NIGHTLY_MAX_AGE_HOURS ?? 72),
      }),
    };
  };
  const judgeRealEngines = () => realEngineVerdict(
    listNightlyRuns({ repository, workflow: nightlyWorkflow, sha }), sha, {
      jobsFor: run => listAttemptJobs({ repository, run }),
      publish: process.env.PUBLISH !== "false",
    });
  const requireRealEngines = () => {
    const real = judgeRealEngines();
    if (!["pass", "deferred"].includes(real.state)) {
      console.error(`::error::${real.reason}; refusing release`); process.exit(1);
    }
    console.log(`${real.state === "deferred" ? "::warning::" : ""}${real.reason}`);
    record([real.reason], { real_engine_deferred: String(real.state === "deferred") });
  };
  // Judged again right before the gate passes: CI may have taken hours, and a
  // nightly that was fresh and green at the start can have aged out or been
  // beaten by a newer red one. Strict: no waiting here.
  const recheckNightly = () => {
    const { pending, nightly } = judgeNightly();
    if (nightly.ok && !pending) { requireRealEngines(); return; }
    console.error(`::error::${pending ? `a ${nightlyWorkflow} run for ${sha} has not completed` : nightly.reason} (rechecked after CI); refusing`);
    process.exit(1);
  };
  // The builds run beside CI, so the nightly may still be running (or about to
  // be dispatched) when this starts: wait, bounded, for it to complete. Only a
  // completed, green, recent nightly on this history passes; a completed red
  // one fails at once.
  for (;;) {
    const { pending, nightly } = judgeNightly();
    if (nightly.ok && !pending) {
      console.log(`ok: ${nightly.reason}`);
      record([`Nightly gate: ${nightly.reason}`], {});
      break;
    }
    const final = !nightly.ok && !pending && !nightlyRetryable(nightly);
    const elapsed = Date.now() - started;
    if (final || elapsed >= waitMs) {
      console.error(`::error::${pending ? `a ${nightlyWorkflow} run for ${sha} has not completed` : nightly.reason}${elapsed >= waitMs ? ` after ${Math.round(elapsed / 60000)} minutes` : ""}; a release needs the latest ${nightlyWorkflow} green (run it on this commit with workflow_dispatch)`);
      process.exit(1);
    }
    console.log(`${pending ? `a ${nightlyWorkflow} run for ${sha} is still running` : nightly.reason}; checking again in 60s`);
    await new Promise(resolve => setTimeout(resolve, 60_000));
  }
  for (;;) {
    const real = judgeRealEngines();
    if (["pass", "deferred"].includes(real.state)) { requireRealEngines(); break; }
    if (real.state === "fail" || Date.now() - started >= waitMs) {
      console.error(`::error::${real.reason}; refusing release`); process.exit(1);
    }
    console.log(`${real.reason}; checking again in 60s`);
    await new Promise(resolve => setTimeout(resolve, 60_000));
  }
  // The Windows ACL tests live in native-addon-msvc.yml, outside ci.yml: required here, no waiver, bounded wait for a running one.
  const nativeWorkflow = process.env.NATIVE_ADDON_WORKFLOW || "native-addon-msvc.yml";
  for (;;) {
    const nativeRuns = listNightlyRuns({ repository, workflow: nativeWorkflow });
    const native = nativeAddonVerdict(nativeRuns, sha, {
      ancestor: runSha => /^[0-9a-f]{40}$/.test(String(runSha)) && isAncestor(runSha, sha),
      stale: runSha => nativeFilesChanged(runSha, sha),
      runsAcl: runSha => (readCommitted(runSha, `.github/workflows/${nativeWorkflow}`) ?? "").includes("MURAGE_REQUIRE_WINDOWS_NATIVE"),
    });
    const pending = nativeRuns.some(run => run?.status !== "completed" && /^[0-9a-f]{40}$/.test(String(run?.head_sha)) && (run.head_sha === sha || isAncestor(run.head_sha, sha)));
    if (native.ok && !pending) { console.log(`ok: ${native.reason}`); record([`Windows ACL gate: ${native.reason}`], {}); break; }
    const elapsed = Date.now() - started;
    if ((!pending && native.run && native.run.conclusion !== "success") || elapsed >= waitMs) {
      console.error(`::error::${pending ? `a ${nativeWorkflow} run on this history has not completed` : native.reason}${elapsed >= waitMs ? ` after ${Math.round(elapsed / 60000)} minutes` : ""}; a release needs ${nativeWorkflow} green on this commit (run it with workflow_dispatch)`);
      process.exit(1);
    }
    console.log(`${pending ? `a ${nativeWorkflow} run is still running` : native.reason}; checking again in 60s`);
    await new Promise(resolve => setTimeout(resolve, 60_000));
  }
  const jobsFor = run => listAttemptJobs({ repository, run });
  for (;;) {
    const runs = listRuns({ repository, workflow, sha });
    const verdict = ciVerdict(runs, sha, { jobsFor });
    if (verdict.state === "pass") {
      recheckNightly();
      console.log(`ok: ${verdict.reason}`);
      record([`CI gate: ${verdict.reason}${waiverPath ? ` (waiver ${waiverPath} not needed)` : ""}`], { waived: "false" });
      return;
    }
    if (verdict.state === "fail") {
      if (!waiverPath) { console.error(`::error::${verdict.reason}; refusing to release a commit CI did not pass`); process.exit(1); }
      // A file cannot name the commit that contains it, so the waiver is read
      // from the commit this run was dispatched from (WAIVER_FROM, github.sha),
      // which must descend from the pinned commit.
      const waiverFrom = /^[0-9a-f]{40}$/.test(process.env.WAIVER_FROM ?? "") ? process.env.WAIVER_FROM : sha;
      if (!isAncestor(sha, waiverFrom)) { console.error(`::error::${verdict.reason}; waiver refused: dispatch commit ${waiverFrom} does not descend from the pinned ${sha}`); process.exit(1); }
      const result = waiverVerdict({ eventName, waiverPath, waiverText: readCommitted(waiverFrom, waiverPath), sha, runs, jobsFor });
      if (!result.ok) { console.error(`::error::${verdict.reason}; waiver refused: ${result.reason}`); process.exit(1); }
      recheckNightly();
      // The waiver covers its named classes only: every red in the run must be one of the test files they name.
      let covered;
      try { covered = failuresVerdict({ waiver: result.waiver, jobs: listRunJobs({ repository, run: verdict.run }) }); }
      catch (error) { covered = { ok: false, reason: error.message }; }
      if (!covered.ok) { console.error(`::error::${verdict.reason}; waiver refused: ${covered.reason}`); process.exit(1); }
      console.log(`ok: ${covered.reason}`);
      const { waiver } = result;
      console.log(`::warning::${result.reason}`);
      record([
        "## CI waiver used",
        "",
        `- Commit: \`${sha}\``,
        `- Failing CI run: [${waiver.runId}](${waiver.run.html_url ?? ""}) (${waiver.run.conclusion})`,
        `- Waiver file: \`${waiver.path}\` (sha256 \`${waiver.sha256}\`)`,
        `- Critical: ${waiver.critical}`,
        `- Approved by ${waiver.approver} on ${waiver.date}`,
        "- Reviewed failure classes:",
        ...waiver.classes.map(item => `  - ${item}`),
      ], {
        waived: "true",
        waiver_path: waiver.path,
        waiver_sha256: waiver.sha256,
        waiver_run: waiver.runId,
        waiver_run_url: String(waiver.run.html_url ?? "").replace(/[\r\n]/g, ""),
        waiver_approval: `${waiver.approver} on ${waiver.date}`,
      });
      return;
    }
    const elapsed = Date.now() - started;
    if (verdict.state === "none" && elapsed >= graceMs) { console.error(`::error::${verdict.reason} after ${Math.round(elapsed / 60000)} minutes; refusing to release an untested commit`); process.exit(1); }
    if (verdict.state === "wait" && elapsed >= waitMs) { console.error(`::error::${verdict.reason} after ${Math.round(elapsed / 60000)} minutes; refusing`); process.exit(1); }
    console.log(`${verdict.reason}; checking again in 60s`);
    await new Promise(resolve => setTimeout(resolve, 60_000));
  }
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
