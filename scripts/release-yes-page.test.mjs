// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { removeTempDirSync } from "../server/testing/cleanup.ts";
import { sha256, writeReceipts } from "./release-canary/receipts-fixture.mjs";
import * as yesPage from "./release-yes-page.mjs";
const { buildPage, executedTests, expectedTests } = yesPage;

const CUT = "a".repeat(40), PUBLIC = "b".repeat(40), OTHER = "c".repeat(40), PREVIOUS = "e".repeat(40), PACKAGE = "Murage-1.0.27-x86_64.AppImage";
let dir, input;
const put = (name, text) => { const file = join(dir, name); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, typeof text === "string" ? text : JSON.stringify(text)); return file; };
const report = (...files) => ({ testResults: files.map(([name, ...statuses]) => ({ name: `/home/runner/work/x/x/${name}`, status: statuses.includes("failed") ? "failed" : "passed", assertionResults: statuses.map(status => ({ status })) })) });
const comparison = (over = {}) => ({ run: "2", older: "1", sha: PUBLIC, olderSha: PREVIOUS, unread: [], unfinished: [], jobs: [], ...over });

/** Everything given and good. */
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "yes-page-"));
  put("package.json", { scripts: { "test:node": "node --test scripts/c.node-test.mjs" } });
  put(".github/workflows/ci.yml", "jobs:\n  a:\n    steps:\n      - run: pnpm test:node\n");
  put("ci/gate-tests.txt", "server/a.test.ts\tall\ta chat is kept\nserver/b.test.ts\tlinux\ta payment is asked\nscripts/c.node-test.mjs\tall\tthe app opens\n");
  put("ci/extended-tests.txt", "");
  put("vite.config.ts", 'export default { test: { include: ["server/**/*.test.ts"], exclude: [] } };\n');
  put("scripts/c.node-test.mjs", "");
  const ran = {};
  for (const os of ["linux", "mac", "windows"]) {
    ran[os] = join(dir, "ran", os);
    put(`ran/${os}/COMMIT`, `${PUBLIC}\n`);
    put(`ran/${os}/1.json`, report(["server/a.test.ts", "passed"], ["scripts/c.node-test.mjs", "passed"], ...(os === "linux" ? [["server/b.test.ts", "passed", "skipped"]] : [])));
  }
  writeReceipts(join(dir, "receipts"), { sha: PUBLIC, packageName: PACKAGE, packageBytes: "app" });
  input = {
    cut: { version: "1.0.27", commit: CUT, previous: PREVIOUS, at: "2026-12-27T11:00:00.000Z", included: [{ sha: "d".repeat(40), subject: "Keep the chat" }], merged: ["fix/1027-chat"], missed: [], empty: [] },
    public: PUBLIC, missing: ["designs/plan.md", "docs/plans/a.md"], "left-out": put("left-out.txt", "# internal\ndesigns\ndocs/plans/\n"), ran, failures: [put("compare.json", comparison())], promised: put("promised.tsv", "P1\tfix/1027-chat\tChats are kept\nP2\tddddddd\tby commit\n"),
    sums: put("SHA256SUMS", `${sha256("app")}  ${PACKAGE}\n`), receipts: join(dir, "receipts"),
    canaries: put("canaries.txt", `MAC PASS 1.0.27 ${CUT.slice(0, 12)}\nWIN PASS 1.0.27 ${PUBLIC.slice(0, 12)}\nLINUX PASS 1.0.27 ${CUT.slice(0, 12)}\n`),
    gaps: put("gaps.txt", "# none known\n"),
  };
});
afterEach(() => removeTempDirSync(dir));
const page = (over = {}) => buildPage({ ...input, ...over }, dir);

it("has no open point only when everything is given and good", () => {
  const { page: text, open } = page();
  expect(open).toEqual([]);
  expect(text).toContain("**No open points.**");
  expect(text).toContain("- Keep the chat");
  expect(text).toContain("It leaves out 2 files of the cut; every other file is the same.");
  expect(text).toContain("2 of 2 promises are in.");
  expect(text).toContain("| Linux | 3 | 3 | 0 | 0 | 0 |");
  expect(text).toContain("| Windows | 2 | 2 | 0 | 0 | 0 |");
  expect(text).toContain("all five passed on the signed files");
});

it("never counts something missing as good", () => {
  const { open } = buildPage({ cut: input.cut, public: PUBLIC }, dir);
  expect(open).toEqual(["Public copy: not compared with the cut", "List of promises: not given", "Linux tests: no run given", "Mac tests: no run given", "Windows tests: no run given",
    "Comparison with the last release: not given", "Installed-app runs: not given", "Real turns on every engine: not given", "Known open points: not given"]);
});

it("names a promise that missed the cut", () => {
  const { page: text, open } = page({ promised: put("promised.tsv", "P1\tfix/1027-chat\tChats are kept\nP3\tfix/1027-late\tFaster start\n") });
  expect(open).toEqual(["1 promised change is not in"]);
  expect(text).toContain("- P3: Faster start (fix/1027-late)");
  expect(page({ promised: put("bad.tsv", "only words\n") }).open[0]).toContain("cannot read the promise");
});

it("lists expected files that did not run, skipped every test, or failed, per system", () => {
  put("ran/linux/1.json", report(["server/a.test.ts", "passed", "failed"], ["server/b.test.ts", "skipped", "skipped"]));
  const { page: text, open } = page();
  expect(text).toContain("| Linux | 3 | 1 | 1 | 1 | 1 |");
  expect(text).toContain("- Linux, Node tests that no report names: scripts/c.node-test.mjs");
  expect(open).toContain("Linux: 1 Node test files are not shown to have run");
  expect(text).toContain("- Linux, skipped whole: server/b.test.ts");
  expect(text).toContain("- server/a.test.ts (Linux): a chat is kept");
  expect(open).toHaveLength(3);
});

it("takes no test run of another build, and none that names no build", () => {
  put("ran/mac/COMMIT", OTHER);
  expect(page().open).toEqual([`Mac tests: the run is of ${OTHER.slice(0, 12)}, not of this build`]);
  expect(() => executedTests(join(dir, "receipts"), { commit: CUT, public: PUBLIC })).toThrow("no COMMIT file");
  put("ran/mac/COMMIT", CUT);
  put("ran/mac/2.json", '{"message":"API rate limit exceeded"}');
  expect(page().open).toEqual(["Mac tests: 2.json is not a Vitest report"]);
});

it("reads the default reporter's log lines too", () => {
  put("log/COMMIT", CUT);
  put("log/shard.log", ["2026-12-24T16:49:31.0598674Z  ✓ server/a.test.ts (12 tests) 30ms", " ❯ server/b.test.ts (3 tests | 1 failed) 9ms", " ↓ scripts/c.node-test.mjs (2 tests | 2 skipped)", " ❯ server/index.test.ts:13:28"].join("\n"));
  expect([...executedTests(join(dir, "log"), { commit: CUT, public: PUBLIC })]).toEqual([["server/a.test.ts", "ran"], ["server/b.test.ts", "failed"], ["scripts/c.node-test.mjs", "skipped"]]);
});

it("shows new and old failures apart, and what is not known", () => {
  const jobs = [{ name: "Shard 1", fresh: ["a > new"], old: ["a > old"], gone: [], noName: false }, { name: "Shard 2", fresh: [], old: [], gone: [], noName: true }];
  const { page: text, open } = page({ failures: [put("compare.json", comparison({ jobs, unread: [{}], unfinished: [{ run: "1", job: "Shard 3", why: "missing, run 2 has it" }] }))] });
  expect(open.join()).toContain("Shard 3 (run 1: missing, run 2 has it)");
  expect(text).toMatch(/New: 1\n- a > new \[Shard 1\]/);
  expect(text).toMatch(/Already failing before: 1\n- a > old \[Shard 1\]/);
  expect(open).toHaveLength(5);
  expect(page({ failures: [put("other.json", comparison({ sha: OTHER }))] }).open[0]).toContain("not of this build");
});

it("names what a green job failed before, and doubts an older run that is not shown to be the last release", () => {
  const jobs = [{ name: "Shard 1", conclusion: "success", fresh: [], old: [], gone: ["a > was red"], noName: false }];
  const good = page({ failures: [put("compare.json", comparison({ jobs }))] });
  expect(good.open).toEqual([]);
  expect(good.page).toMatch(/Failing before, not now: 1\n- a > was red \[Shard 1\]/);
  for (const olderSha of [OTHER, undefined]) expect(page({ failures: [put("compare.json", comparison({ olderSha }))] }).open).toEqual([expect.stringContaining("taken for the last release")]);
});

it("names every file the public copy lacks and the list does not allow", () => {
  const missing = [...input.missing, "server/index.ts", "designs-kept.md"];
  const { page: text, open } = page({ missing });
  expect(open).toEqual(["Public copy: 2 files are missing that the list does not allow"]);
  expect(text).toContain("- server/index.ts\n- designs-kept.md");
  expect(page({ missing, "left-out": undefined }).open).toEqual(["List of what the public copy may leave out: not given"]);
  expect(page({ "left-out": put("left-out.txt", "designs\n!designs/plan.md\ndocs/plans\n") }).open).toEqual(["Public copy: 1 files are missing that the list does not allow"]);
  expect(page({ missing: [], "left-out": undefined }).open).toEqual([]);
});

it("takes no empty list for a good one", () => {
  expect(page({ gaps: put("no-gaps.txt", "") }).open).toEqual(['Known open points: the file names none and does not say "# none known"']);
  expect(page({ gaps: put("issue-gaps.txt", "#4711 the start is slow\n") }).open).toEqual(["#4711 the start is slow"]);
  expect(page({ promised: put("promised.tsv", "# to do\n") }).open).toEqual(["List of promises: the file names no promise"]);
});

it("shows a failure outside the expected tests, and a failed run that names no test", () => {
  put("ran/linux/2.json", report(["server/late.test.ts", "failed"]));
  const { page: text, open } = page();
  expect(open).toEqual(["1 test files have a failure"]);
  expect(text).toContain("- server/late.test.ts (Linux): not one of the gate tests");
  put("ran/linux/2.json", { success: false, ...report(["server/a.test.ts", "passed"]) });
  expect(page().open).toEqual(["Linux tests: 2.json says the run failed and names no failed test"]);
});

it("takes no log of a failed run for a good one because every file in it passed", () => {
  for (const end of ["     Errors  1 error", "2026-12-24T16:49:31.0598674Z ##[error]Process completed with exit code 1."]) {
    put("ran/linux/shard.log", ` ✓ server/a.test.ts (12 tests) 30ms\n${end}\n`);
    expect(page().open).toEqual(["Linux tests: shard.log says the run failed and names no failed test"]);
  }
  put("ran/linux/1.json", report(["server/b.test.ts", "passed"], ["scripts/c.node-test.mjs", "passed"]));
  put("ran/linux/shard.log", " ✓ server/a.test.ts (12 tests) 30ms\n");
  expect(page().open).toEqual([]);
  put("ran/linux/1.json", report(["server/a.test.ts", "passed"], ["scripts/c.node-test.mjs", "passed"]));
  put("ran/linux/shard.log", "");
  expect(page().open).toEqual(["Linux: 1 expected test files did not run"]);
});

it("asks about branches that missed the cut", () => {
  const { page: text, open } = page({ cut: { ...input.cut, missed: [{ branch: "fix/1027-late", sha: OTHER, commits: [{ sha: OTHER, subject: "Late" }] }] } });
  expect(open).toEqual(["1 branches of this version have changes that missed the cut"]);
  expect(text).toContain("missed the cut: fix/1027-late.");
});

it("takes an older run for the last release only when its commit holds the whole of it", () => {
  const git = (...args) => { const { status, stdout, stderr } = spawnSync("git", ["-C", dir, "-c", "user.name=ci", "-c", "user.email=ci@example.invalid", ...args], { encoding: "utf8" }); if (status) throw new Error(stderr); return stdout.trim(); };
  put("designs/plan.md", "plan"); git("init", "-q"); git("add", "designs", "package.json", "vite.config.ts"); git("commit", "-qm", "last release");
  const cut = { ...input.cut, previous: git("rev-parse", "HEAD") };
  const without = (...paths) => { git("rm", "-qr", "--cached", ...paths); const sha = git("commit-tree", "-m", "public", git("write-tree")); git("reset", "-q"); return sha; };
  const open = (olderSha, over = {}) => page({ cut, failures: [put("compare.json", comparison({ olderSha }))], ...over }).open;
  expect(open(cut.previous)).toEqual([]);
  expect(open(without("designs"))).toEqual([]);
  expect(open(without("designs"), { missing: [], "left-out": undefined })).toEqual([expect.stringContaining("taken for the last release")]);
  expect(open(without("designs", "package.json"))).toEqual([expect.stringContaining("taken for the last release")]);
});

it("asks about a change that was taken back", () => {
  const cut = { ...input.cut, included: [...input.cut.included, { sha: OTHER, subject: 'Revert "Keep the chat"' }], empty: ["fix/1027-nothing"] };
  const { page: text, open } = page({ cut });
  expect(open).toEqual(['Taken back, check what was promised: Revert "Keep the chat"']);
  expect(text).toContain("Branches that show no change of their own: fix/1027-nothing.");
});

it("takes the last installed-app line for this build only, and all five engine receipts", () => {
  const canaries = put("canaries.txt", `MAC PASS 1.0.27 ${CUT.slice(0, 12)}\nMAC FAIL 1.0.27 ${CUT.slice(0, 12)} no update button\nWIN PASS 1.0.27 ${OTHER.slice(0, 12)}\nLINUX PASS 1.0.26 ${CUT.slice(0, 12)}\n`);
  const sums = put("SHA256SUMS", `${sha256("another app")}  ${PACKAGE}\n`);
  const { open } = page({ canaries, sums });
  expect(open.slice(0, 3)).toEqual(["Mac: FAILED, no update button", "Windows: not run on this build", "Linux: not run on this build"]);
  expect(open[3]).toContain("sha256 differs from the staged asset");
});

it("shows a list of known open points nobody gave as an open point, and each point that was given", () => {
  expect(page({ gaps: undefined }).open).toEqual(["Known open points: not given"]);
  expect(page({ gaps: join(dir, "nowhere.txt") }).open).toEqual(["Known open points: file not found"]);
  expect(page({ gaps: put("gaps.txt", "- The Windows rehearsal was not run\n") }).open).toEqual(["The Windows rehearsal was not run"]);
});

it("accepts a public commit only when every file in it is the file of the cut", () => {
  const work = join(dir, "work"), git = (...args) => { const { status, stdout, stderr } = spawnSync("git", ["-C", work, "-c", "user.name=ci", "-c", "user.email=ci@example.invalid", ...args], { encoding: "utf8" }); if (status) throw new Error(stderr); return stdout.trim(); };
  const commit = files => { for (const [name, text] of Object.entries(files)) put(`work/${name}`, text); git("add", "-A"); git("commit", "-qm", "x"); return git("rev-parse", "HEAD"); };
  mkdirSync(work); git("init", "-q");
  const cut = commit({ "app.js": "1", "docs/internal.md": "notes" });
  // The public copy is its own history without the internal files.
  git("checkout", "-q", "--orphan", "public"); git("rm", "-qf", "docs/internal.md"); const copy = commit({});
  const other = commit({ "app.js": "2" }), more = commit({ "app.js": "1", "extra.js": "x" });
  expect(yesPage.publicCopy(work, cut, cut)).toEqual([]);
  expect(yesPage.publicCopy(work, cut, copy)).toEqual(["docs/internal.md"]);
  expect(() => yesPage.publicCopy(work, cut, other)).toThrow(/is not a copy of the cut .*app\.js/);
  expect(() => yesPage.publicCopy(work, cut, more)).toThrow(/is not a copy of the cut .*extra\.js/);
  git("rm", "-qrf", "."); git("commit", "-qm", "empty"); const empty = git("rev-parse", "HEAD");
  expect(() => yesPage.publicCopy(work, cut, empty)).toThrow(/is not a copy of the cut/);
  expect(() => yesPage.publicCopy(work, cut, OTHER)).toThrow(/cannot be read/);
});

it("makes no page for a public commit it cannot tie to the cut", () => {
  const script = fileURLToPath(new URL("./release-yes-page.mjs", import.meta.url));
  const head = spawnSync("git", ["-C", dirname(script), "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
  const run = spawnSync(process.execPath, [script, "--cut", put("cut.json", { ...input.cut, commit: head }), "--public", OTHER], { encoding: "utf8" });
  expect(run.status).toBe(2);
  expect(run.stdout).toBe("");
  expect(run.stderr).toContain(`the public commit ${OTHER.slice(0, 12)} cannot be read`);
});

it("puts a product file that the public commit lacks on the page of the real command", () => {
  const script = fileURLToPath(new URL("./release-yes-page.mjs", import.meta.url)), root = dirname(dirname(script));
  const run = (env, ...args) => { const { status, stdout, stderr } = spawnSync("git", ["-C", root, "-c", "user.name=ci", "-c", "user.email=ci@example.invalid", ...args], { encoding: "utf8", env: { ...process.env, ...env } }); if (status) throw new Error(stderr); return stdout.trim(); };
  const head = run({}, "rev-parse", "HEAD");
  // The public commit is made beside this repository, which is only read.
  const env = { GIT_INDEX_FILE: join(dir, "index"), GIT_OBJECT_DIRECTORY: join(dir, "objects"), GIT_ALTERNATE_OBJECT_DIRECTORIES: run({}, "rev-parse", "--path-format=absolute", "--git-path", "objects") };
  mkdirSync(env.GIT_OBJECT_DIRECTORY);
  run(env, "read-tree", head); run(env, "rm", "-q", "--cached", "package.json", "LICENSE");
  const copy = run(env, "commit-tree", "-m", "public", run(env, "write-tree")), out = join(dir, "page.md");
  const made = spawnSync(process.execPath, [script, "--cut", put("cut.json", { ...input.cut, commit: head }), "--public", copy, "--left-out", put("left-out.txt", "LICENSE\n"), "--out", out], { encoding: "utf8", env: { ...process.env, ...env } });
  expect(made.status, made.stderr).toBe(1);
  const text = readFileSync(out, "utf8");
  expect(text).toContain("- Public copy: 1 files are missing that the list does not allow\n");
  expect(text).toContain("- package.json\n");
  expect(text).not.toContain("- LICENSE");
});

it("expects this repository's own gate files, and refuses a checkout that is not the cut", () => {
  const linux = expectedTests("linux");
  expect(linux).toContain("scripts/release-yes-page.test.mjs");
  expect(linux.length).toBeGreaterThan(5000);
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./release-yes-page.mjs", import.meta.url)), "--cut", put("cut.json", input.cut), "--public", PUBLIC], { encoding: "utf8" });
  expect(run.status).toBe(2);
  expect(run.stderr).toContain("not at the cut");
});

it("makes no page while a test list in the checkout is not the committed one", () => {
  // The command finds its repository from its own place, so its script folder is put into a small one.
  const root = join(dir, "checkout"), here = dirname(fileURLToPath(new URL("./release-yes-page.mjs", import.meta.url)));
  cpSync(here, join(root, "scripts"), { recursive: true });
  symlinkSync(join(dirname(here), "node_modules"), join(root, "node_modules"), "junction");
  for (const name of ["package.json", "vite.config.ts", ".github/workflows/ci.yml", "ci/gate-tests.txt", "ci/extended-tests.txt"]) { mkdirSync(dirname(join(root, name)), { recursive: true }); cpSync(join(dir, name), join(root, name)); }
  writeFileSync(join(root, ".gitignore"), "node_modules\n");
  const git = (...args) => { const { status, stdout, stderr } = spawnSync("git", ["-C", root, "-c", "user.name=ci", "-c", "user.email=ci@example.invalid", ...args], { encoding: "utf8" }); if (status) throw new Error(stderr); return stdout.trim(); };
  git("init", "-q"); git("add", "."); git("commit", "-q", "-m", "cut");
  const head = git("rev-parse", "HEAD"), out = join(dir, "page.md"), cut = put("cut.json", { ...input.cut, commit: head });
  const run = () => spawnSync(process.execPath, [join(root, "scripts", "release-yes-page.mjs"), "--cut", cut, "--public", head, "--out", out], { encoding: "utf8" });
  expect(run().status, "setup: a clean checkout gets its page").toBe(1);
  expect(readFileSync(out, "utf8")).toContain("your yes or no");
  rmSync(out);
  writeFileSync(join(root, "ci", "gate-tests.txt"), "server/a.test.ts\tall\ta chat is kept\n");
  const changed = run();
  expect(changed.status).toBe(2);
  expect(changed.stderr).toContain("ci/gate-tests.txt");
  expect(existsSync(out)).toBe(false);
  git("checkout", "-q", "ci/gate-tests.txt");
  writeFileSync(join(root, "ci", "new-tests.txt"), "server/c.test.ts\tall\tnew\n");
  expect(run()).toMatchObject({ status: 2, stderr: expect.stringContaining("ci/new-tests.txt") });
});
