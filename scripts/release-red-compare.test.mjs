// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { removeTempDirSync } from "../server/testing/cleanup.ts";

const script = fileURLToPath(new URL("./release-red-compare.mjs", import.meta.url));
const T = "2026-12-24T16:49:31.0598674Z ";
const log = (...lines) => `\uFEFF${["Current runner version: '2.338.2'", ...lines].map(line => T + line).join("\n")}\n`;
const RATE = '{"message":"API rate limit exceeded for user ID 1.","documentation_url":"https://docs.github.com/rest"}';
const BLOB = '\uFEFF<?xml version="1.0" encoding="utf-8"?><Error><Code>BlobNotFound</Code><Message>The specified blob does not exist.</Message></Error>';
let dir, answers;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "red-compare-")); answers = {}; });
afterEach(() => removeTempDirSync(dir));

const jobsOf = (sha, ...list) => ({ body: JSON.stringify([{ total_count: list.length, jobs: list.map(([id, name, conclusion]) => ({ id, name, conclusion, head_sha: sha })) }]) });
const jobs = (...list) => jobsOf("a".repeat(40), ...list);
/** Runs the real command with a `gh` on PATH that answers from `answers` (path ending -> { body, code }). */
function compare() {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  // The runs themselves have ended, unless a test says otherwise.
  writeFileSync(join(dir, "answers.json"), JSON.stringify({ ...answers, "runs/2": answers["runs/2"] ?? finished, "runs/1": answers["runs/1"] ?? finished }));
  writeFileSync(join(bin, "gh"), `#!${process.execPath}
const { readFileSync, appendFileSync } = require("node:fs");
const path = process.argv.at(-1), answers = JSON.parse(readFileSync(${JSON.stringify(join(dir, "answers.json"))}, "utf8"));
appendFileSync(${JSON.stringify(join(dir, "calls.txt"))}, path + "\\n");
const key = Object.keys(answers).find(key => key.endsWith("/") ? path.includes(key) : path.endsWith(key)), answer = answers[key] ?? { body: "no answer", code: 1 };
process.stdout.write(answer.body);
if (answer.code) { process.stderr.write("gh: HTTP 403\\n"); process.exitCode = answer.code; }
`);
  chmodSync(join(bin, "gh"), 0o755);
  return spawnSync(process.execPath, [script, "2", "1", "--logs", join(dir, "logs"), "--json", join(dir, "out.json")],
    { encoding: "utf8", env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` } });
}
const rmLog = id => rmSync(join(dir, "logs", `${id}.log`));
const finished = { body: JSON.stringify({ status: "completed", path: ".github/workflows/ci.yml@main" }) };
const result = () => JSON.parse(readFileSync(join(dir, "out.json"), "utf8"));

it("lists new, old and gone failures by name", () => {
  answers = { "runs/2/": jobs([20, "Vitest shard 1", "failure"], [21, "Lint", "success"]), "runs/1/": jobs([10, "Vitest shard 1", "failure"], [11, "Lint", "success"]),
    "jobs/20/": { body: log("FAIL  a.test.ts > one", "FAIL  a.test.ts > two") }, "jobs/10/": { body: log("FAIL  a.test.ts > one", "FAIL  b.test.ts > three") } };
  const run = compare();
  expect(run.status, run.stderr).toBe(0);
  expect(result().sha).toBe("a".repeat(40));
  expect(result().jobs).toMatchObject([{ fresh: ["a.test.ts > two"], old: ["a.test.ts > one"], gone: ["b.test.ts > three"], noName: false }]);
  expect(run.stdout).toContain("red jobs 1, new failures 1, old 1, gone 1, unread logs 0, unfinished jobs 0");
});

it.each([
  ["a rate limit answer with exit 1", { body: RATE, code: 1 }],
  ["a rate limit answer with exit 0", { body: RATE }],
  ["a missing log page", { body: BLOB }],
  ["an empty answer", { body: "" }],
])("never takes %s for a job log without failures", (_name, answer) => {
  answers = { "runs/2/": jobs([20, "Vitest shard 1", "failure"]), "runs/1/": jobs([10, "Vitest shard 1", "success"]), "jobs/20/": answer };
  const first = compare();
  expect(first.status).toBe(1);
  expect(first.stdout).toContain("Vitest shard 1: failure, UNREAD, failures unknown");
  expect(first.stderr).toContain("NOT COMPLETE");
  expect(result().unread).toHaveLength(1);
  expect(existsSync(join(dir, "logs", "20.log"))).toBe(false);
  // the next run asks again and then finds the failure
  answers["jobs/20/"] = { body: log("FAIL  a.test.ts > one") };
  expect(compare().status).toBe(0);
  expect(result().jobs[0].fresh).toEqual(["a.test.ts > one"]);
  // and a kept log is not asked for a third time
  delete answers["jobs/20/"];
  expect(compare().status).toBe(0);
});

it("does not trust an error page an earlier tool kept as a log", () => {
  mkdirSync(join(dir, "logs"));
  writeFileSync(join(dir, "logs", "20.log"), RATE);
  answers = { "runs/2/": jobs([20, "Vitest shard 1", "failure"]), "runs/1/": jobs([10, "Vitest shard 1", "success"]), "jobs/20/": { body: log("FAIL  a.test.ts > one") } };
  expect(compare().status).toBe(0);
  expect(result().jobs[0].fresh).toEqual(["a.test.ts > one"]);
});

it("calls nothing new or old when the older log cannot be read", () => {
  answers = { "runs/2/": jobs([20, "Vitest shard 1", "failure"]), "runs/1/": jobs([10, "Vitest shard 1", "failure"]),
    "jobs/20/": { body: log("FAIL  a.test.ts > one") }, "jobs/10/": { body: RATE, code: 1 } };
  expect(compare().status).toBe(1);
  expect(result()).toMatchObject({ jobs: [{ unread: true, fresh: [], old: [], names: ["a.test.ts > one"] }], unread: [{ run: "1", job: "Vitest shard 1" }] });
});

it("stops when the job list is an error or incomplete, and names cut-off and unfinished jobs", () => {
  answers = { "runs/2/": { body: RATE, code: 1 }, "runs/1/": jobs([10, "x", "success"]) };
  expect(compare()).toMatchObject({ status: 1, stdout: "" });
  answers["runs/2/"] = { body: JSON.stringify([{ total_count: 2, jobs: [{ id: 20, name: "x", conclusion: "failure" }] }]) };
  expect(compare().stderr).toContain("read 1 of 2 jobs");
  answers = { "runs/2/": jobs([20, "Shard", "cancelled"], [21, "Slow", null]), "runs/1/": jobs([10, "Shard", "success"]), "jobs/20/": { body: log("The operation was canceled.") } };
  const run = compare();
  expect(run.status).toBe(1);
  expect(run.stdout).toContain("NO TEST NAMED");
  expect(run.stdout).toContain("NOT FINISHED Slow");
});

const green = [["Lint", "success"], ["Vitest shard 1", "success"]];
const list = (first, rows) => jobs(...rows.map(([name, conclusion], i) => [first + i, name, conclusion]));
it.each([
  ["the new run lists no job", [], green, /run 2 lists no job/],
  ["the older run lists no job", green, [], /run 1 lists no job/],
  ["two new jobs have one name", [...green, ["Lint", "success"]], green, /run 2 lists "Lint" more than once/],
  ["two older jobs have one name", green, [...green, ["Lint", "success"]], /run 1 lists "Lint" more than once/],
  ["a job of the older run is missing", [["Lint", "success"]], green, /NOT FINISHED Vitest shard 1 \(run 2: missing/],
  ["the new run has a job the older one lacks", green, [["Lint", "success"]], /NOT FINISHED Vitest shard 1 \(run 1: missing, run 2 has it\)/],
  ["a job was skipped", [["Lint", "success"], ["Vitest shard 1", "skipped"]], green, /NOT FINISHED Vitest shard 1 \(run 2: skipped/],
  ["a job ended without a verdict", [["Lint", "success"], ["Vitest shard 1", "neutral"]], green, /NOT FINISHED Vitest shard 1 \(run 2: neutral/],
  ["a job was cut off", [["Lint", "success"], ["Vitest shard 1", "cancelled"]], green, /NOT FINISHED Vitest shard 1 \(run 2: cancelled/],
  ["an older job had not finished", green, [["Lint", "success"], ["Vitest shard 1", null]], /NOT FINISHED Vitest shard 1 \(run 1: no result/],
  ["an older job was skipped", green, [["Lint", "success"], ["Vitest shard 1", "skipped"]], /NOT FINISHED Vitest shard 1 \(run 1: skipped/],
])("is never complete when %s", (_name, now, before, reason) => {
  answers = { "runs/2/": list(20, now), "runs/1/": list(10, before), "jobs/21/": { body: log("The operation was canceled.") } };
  const run = compare();
  expect(run.status, run.stdout).toBe(1);
  expect(run.stdout + run.stderr).toMatch(reason);
});

it("is not complete while a run is still going, even when every job listed so far is green", () => {
  answers = { "runs/2/": list(20, green), "runs/1/": list(10, green), "runs/2": { body: JSON.stringify({ status: "in_progress", path: ".github/workflows/ci.yml" }) } };
  const run = compare();
  expect(run.status, run.stdout).toBe(1);
  expect(run.stdout).toContain("(run 2: the run is in_progress)");
});

it("compares runs of the test workflow only", () => {
  answers = { "runs/2/": list(20, [["Analyze", "success"]]), "runs/1/": list(10, [["Analyze", "success"]]), "runs/2": { body: JSON.stringify({ status: "completed", path: ".github/workflows/codeql.yml" }) } };
  expect(compare()).toMatchObject({ status: 1, stdout: "", stderr: expect.stringContaining("run 2 is of .github/workflows/codeql.yml") });
});

it("takes no green from a job that still runs, and names no commit for a run whose jobs disagree", () => {
  const mixed = [["Lint", "a", "completed"], ["Vitest shard 1", "b", "in_progress"]].map(([name, sha, status], i) => ({ id: 20 + i, name, conclusion: "success", status, head_sha: sha.repeat(40) }));
  answers = { "runs/2/": { body: JSON.stringify([{ total_count: 2, jobs: mixed }]) }, "runs/1/": list(10, green) };
  const run = compare();
  expect(run.status).toBe(1);
  expect(run.stdout).toContain("NOT FINISHED Vitest shard 1 (run 2: no result (in_progress))");
  expect(result()).toMatchObject({ sha: null, olderSha: "a".repeat(40) });
});

it("lists what a job that is green now failed before", () => {
  answers = { "runs/2/": jobsOf("b".repeat(40), [20, "Vitest shard 1", "success"], [21, "Lint", "success"]), "runs/1/": jobs([10, "Vitest shard 1", "failure"], [11, "Lint", "success"]),
    "jobs/10/": { body: log("FAIL  a.test.ts > one") } };
  const run = compare();
  expect(run.status, run.stderr).toBe(0);
  expect(result()).toMatchObject({ sha: "b".repeat(40), olderSha: "a".repeat(40), jobs: [{ name: "Vitest shard 1", conclusion: "success", before: "failure", fresh: [], old: [], gone: ["a.test.ts > one"], noName: false }] });
  expect(run.stdout).toContain("GONE a.test.ts > one");
  expect(run.stdout).toContain("red jobs 0, new failures 0, old 0, gone 1,");
  // Without the older log, what is gone is not known.
  rmLog(10); answers["jobs/10/"] = { body: RATE, code: 1 };
  expect(compare().status).toBe(1);
  expect(result().unread).toMatchObject([{ run: "1", job: "Vitest shard 1" }]);
});

it("asks for a look when the older red job named no test", () => {
  answers = { "runs/2/": jobs([20, "Shard", "failure"], [21, "Two", "success"]), "runs/1/": jobs([10, "Shard", "failure"], [11, "Two", "failure"]),
    "jobs/20/": { body: log("FAIL  a.test.ts > one") }, "jobs/10/": { body: log("The runner has received a shutdown signal.") }, "jobs/11/": { body: log("out of memory") } };
  const run = compare();
  expect(run.stdout.match(/NO TEST NAMED/g)).toHaveLength(2);
  expect(run.status).toBe(1);
  expect(run.stderr).toContain("NOT COMPLETE");
  expect(result().jobs.map(job => job.noName)).toEqual([true, true]);
});

it("accepts the one job a full run always skips, and never compares a run with itself", () => {
  const scoped = ["Scoped Ubuntu human confirmation", "skipped"];
  answers = { "runs/2/": list(20, [...green, scoped]), "runs/1/": list(10, [...green, scoped]) };
  expect(compare()).toMatchObject({ status: 0, stdout: "red jobs 0, new failures 0, old 0, gone 0, unread logs 0, unfinished jobs 0\n" });
  expect(spawnSync(process.execPath, [script, "2", "2"], { encoding: "utf8" }).status).toBe(2);
});

it("exits 1 when a job of the new run is red without a failed test name", () => {
  answers = { "runs/2/": jobs([20, "Shard", "failure"]), "runs/1/": jobs([10, "Shard", "success"]), "jobs/20/": { body: log("##[error]Process completed with exit code 137.") } };
  const run = compare();
  expect(run.stdout).toContain("NO TEST NAMED");
  expect(run.status).toBe(1);
});
