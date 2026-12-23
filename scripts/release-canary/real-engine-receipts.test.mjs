// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// MAIN-RULING R13E: the release refuses unless all five engines' canary receipts are for the exact RC, under 72 h old,
// passed a real tool turn, and name a package whose sha256 equals the staged asset. Driven through the CLI the release
// path runs.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "vitest";
import { removeTempDir } from "../../server/testing/cleanup.ts";
import { FIXTURE_ENGINES, fixtureEvidence, fixtureReceipt, sha256, writeReceipts } from "./receipts-fixture.mjs";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "real-engine-receipts.mjs");
const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);
const ENGINES = FIXTURE_ENGINES;
const hash = sha256;
const PACKAGE = "Murage-1.2.3-x86_64.AppImage";
const SUMS = `${hash("signed-appimage")}  ${PACKAGE}\n${hash("signed-dmg")}  Murage-1.2.3-arm64.dmg\n`;
const evidenceFor = (engine, over = {}) => fixtureEvidence(engine, SHA, { package: { name: PACKAGE, sha256: hash("signed-appimage") }, ...over });
const receipt = (engine, over = {}) => ({ ...fixtureReceipt(engine, SHA, PACKAGE, "signed-appimage", JSON.stringify(evidenceFor(engine))), ...over });
const temps = [];
afterEach(async () => { for (const dir of temps.splice(0)) await removeTempDir(dir); });

function check(dir, { sha = SHA, sums = SUMS } = {}) {
  writeFileSync(join(dir, "SHA256SUMS"), sums);
  const result = spawnSync(process.execPath, [CLI, dir, join(dir, "SHA256SUMS")], { env: { ...process.env, SHA: sha }, encoding: "utf8" });
  return { status: result.status, out: result.stdout + result.stderr };
}
function run(receipts, options) {
  const dir = mkdtempSync(join(tmpdir(), "re-receipts-"));
  temps.push(dir);
  for (const engine of ENGINES) writeFileSync(join(dir, `evidence-real-engine-${engine}.json`), JSON.stringify(evidenceFor(engine)));
  receipts.forEach((item, index) => writeFileSync(join(dir, `real-engine-${item?.engine ?? "x"}-${index}.json`), JSON.stringify(item)));
  return check(dir, options);
}
/** Five receipts written with the fixture writer (receipt + evidence hashed together), then tampered by `after`. */
function runWritten({ evidenceOver, after } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "re-receipts-ev-"));
  temps.push(dir);
  writeReceipts(dir, { sha: SHA, packageName: PACKAGE, packageBytes: "signed-appimage", evidenceOver });
  after?.(dir);
  return check(dir);
}
const five = (engine, over) => ENGINES.map(name => receipt(name, name === engine ? over : {}));

test("five passing receipts for the staged packages pass", () => {
  const result = run(five());
  expect(result.out).toContain("REAL-ENGINE RECEIPTS: all five real engines passed");
  expect(result.status).toBe(0);
});

test("a missing engine is refused", () => {
  const result = run(five().filter(item => item.engine !== "opencode"));
  expect(result.out).toContain("opencode: no receipt");
  expect(result.status).toBe(1);
});

test("no receipts at all are refused", () => {
  const result = run([]);
  expect(result.out).toContain("claude: no receipt");
  expect(result.status).toBe(1);
});

test("an old receipt is refused", () => {
  const result = run(five("gemini", { at: new Date(Date.now() - 73 * 3_600_000).toISOString() }));
  expect(result.out).toContain("gemini: receipt time");
  expect(result.status).toBe(1);
});

test("a future-dated receipt is refused", () => {
  const result = run(five("codex", { at: new Date(Date.now() + 3_600_000).toISOString() }));
  expect(result.out).toContain("codex: receipt time");
  expect(result.status).toBe(1);
});

test("a foreign RC receipt is refused", () => {
  const result = run(five("fuigo", { rc_sha: OTHER }));
  expect(result.out).toContain(`fuigo: receipt is for "${OTHER}"`);
  expect(result.status).toBe(1);
});

test("a failed canary is refused", () => {
  const result = run(five("claude", { pass: false }));
  expect(result.out).toContain("claude: canary did not pass");
  expect(result.status).toBe(1);
});

test("evidence that shows no tool turn is refused", () => {
  const result = runWritten({ evidenceOver: engine => engine === "claude" ? { realEngine: { engine, cards: 0, steers: 0, stopped: 0, completed: 1 } } : {} });
  expect(result.out).toContain("claude: no real turn with a tool");
  expect(result.status).toBe(1);
});

test("a receipt whose evidence file is missing is refused", () => {
  const result = runWritten({ after: dir => rmSync(join(dir, "evidence-real-engine-codex.json")) });
  expect(result.out).toContain("codex: evidence evidence-real-engine-codex.json is missing");
  expect(result.status).toBe(1);
});

test("a receipt whose evidence file was changed after the run is refused", () => {
  const result = runWritten({ after: dir => writeFileSync(join(dir, "evidence-real-engine-gemini.json"), JSON.stringify(fixtureEvidence("gemini", SHA, { realEngine: { cards: 2, completed: 2 } }))) });
  expect(result.out).toContain("gemini: evidence evidence-real-engine-gemini.json does not match its receipt");
  expect(result.status).toBe(1);
});

test("evidence from another RC is refused even when its hash matches", () => {
  const result = runWritten({ evidenceOver: engine => engine === "fuigo" ? { tree: OTHER } : {} });
  expect(result.out).toContain("fuigo: evidence evidence-real-engine-fuigo.json is for another engine or RC");
  expect(result.status).toBe(1);
});

test.each([
  ["a missing package identity", { package: null }],
  ["a different package identity", { package: { name: PACKAGE, sha256: hash("another fixture app") } }],
  ["source mode", { mode: "source" }],
  ["fixture engine", { engines: "fake" }],
  ["another engine's turn", { realEngine: { engine: "codex", cards: 1, completed: 1 } }],
])("the release refuses %s even with matching evidence bytes", (_name, update) => {
  const result = runWritten({ evidenceOver: engine => engine === "claude" ? update : {} });
  expect(result.status).toBe(1);
});

test("the Linux receipt cannot name a non-package staged asset", () => {
  const dir = mkdtempSync(join(tmpdir(), "re-wrong-package-"));
  temps.push(dir);
  const packageName = "latest-linux.yml", packageBytes = "a staged feed";
  writeReceipts(dir, { sha: SHA, packageName, packageBytes });
  const result = check(dir, { sums: `${hash(packageBytes)}  ${packageName}\n` });
  expect(result.status).toBe(1);
});

test("a receipt that names no evidence file, or a path outside the receipts dir, is refused", () => {
  expect(run(five("opencode", { evidence: null })).out).toContain("opencode: receipt names no evidence file");
  const outside = run(five("opencode", { evidence: { file: "../evidence-real-engine-opencode.json", sha256: hash("x") } }));
  expect(outside.out).toContain("opencode: receipt names no evidence file");
  expect(outside.status).toBe(1);
});

test("a package hash that differs from the staged asset is refused", () => {
  const result = run(five("codex", { package: { name: PACKAGE, sha256: hash("unsigned-local-build") } }));
  expect(result.out).toContain(`codex: package ${PACKAGE} sha256 differs from the staged asset`);
  expect(result.status).toBe(1);
});

test("a package that is not a staged asset is refused", () => {
  const result = run(five("gemini", { package: { name: "Murage-local.AppImage", sha256: hash("signed-appimage") } }));
  expect(result.out).toContain("gemini: package \"Murage-local.AppImage\" is not a staged asset");
  expect(result.status).toBe(1);
});

test("a typed sentence is not a receipt", () => {
  const dir = mkdtempSync(join(tmpdir(), "re-receipts-"));
  temps.push(dir);
  writeFileSync(join(dir, "real-engine-claude.json"), JSON.stringify(`${SHA}: engines were fine, reviewed`));
  writeFileSync(join(dir, "SHA256SUMS"), SUMS);
  const result = spawnSync(process.execPath, [CLI, dir, join(dir, "SHA256SUMS")], { env: { ...process.env, SHA }, encoding: "utf8" });
  expect(result.stdout + result.stderr).toContain("receipt for unknown engine undefined");
  expect(result.status).toBe(1);
});

test("a duplicate engine receipt is refused", () => {
  const result = run([...five(), receipt("claude", { pass: false })]);
  expect(result.out).toContain("claude: more than one receipt");
  expect(result.status).toBe(1);
});

test("the canary's receipt names its evidence file and that file's sha256; it passes, and its FAIL verdict is refused", async () => {
  const { releaseReceipt } = await import("../smoothness/real-engine.mjs");
  const dir = mkdtempSync(join(tmpdir(), "re-receipts-pkg-"));
  temps.push(dir);
  const packageFile = join(dir, PACKAGE);
  writeFileSync(packageFile, "signed-appimage");
  const at = new Date().toISOString();
  const write = status => {
    for (const engine of ENGINES) {
      const evidenceFile = join(dir, `evidence-real-engine-${engine}.json`);
      writeFileSync(evidenceFile, JSON.stringify(evidenceFor(engine)));
      const made = releaseReceipt({ engine, sha: SHA, status: engine === "gemini" ? status : "PASS", at, rows: [] },
        { packageFile, evidenceFile, platform: "linux", version: `${engine} 1.0.0` });
      expect(made.evidence).toEqual({ file: `evidence-real-engine-${engine}.json`, sha256: hash(JSON.stringify(evidenceFor(engine))) });
      writeFileSync(join(dir, `real-engine-${engine}.json`), JSON.stringify(made));
    }
    return check(dir);
  };
  expect(write("PASS").status).toBe(0);
  const failed = write("FAIL");
  expect(failed.out).toContain("gemini: canary did not pass");
  expect(failed.status).toBe(1);
});

test("the canary's evidence keeps the run identity and tool-turn counts, and no message text", async () => {
  const canary = await import("../smoothness/real-engine.mjs");
  expect(typeof canary.releaseEvidence).toBe("function");
  const result = { tree: SHA, mode: "packaged", engines: "real", text: "owner prompt", scenarios: { realEngine: { engine: "codex", cards: 1, steers: 1,
    stopped: 1, completed: 1, reply: "RECOVERED secret reply", error: "provider said something" } } };
  const packageInfo = { name: PACKAGE, sha256: hash("signed-appimage") };
  const evidence = canary.releaseEvidence(result, "codex", packageInfo);
  expect(evidence).toEqual({ schema: "murage-real-engine-evidence/1", engine: "codex", tree: SHA, mode: "packaged", engines: "real", package: packageInfo,
    realEngine: { engine: "codex", cards: 1, steers: 1, stopped: 1, completed: 1 } });
  expect(JSON.stringify(evidence)).not.toMatch(/prompt|secret|provider said/);
});
