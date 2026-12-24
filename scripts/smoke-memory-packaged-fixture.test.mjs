// Release rehearsal 48700216408 (macOS Intel, "Qualify packaged smart search") failed before the worker started: the smoke's
// fixture module still asked for prepareRecallContextSync and stopRecallViewMaintenance, which 1.0.25 deleted with the built
// per-thread recall view. This runs the smoke the way release.yml runs it (a staged server directory and an explicit runtime),
// with a runtime manifest for another platform, so a smoke whose fixture builds, seeds and issues the reader's view through the
// app's own modules stops at exactly that platform check, the first step after the fixture.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { removeTempDirSync } from "../server/testing/cleanup.ts";

const checkout = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const roots = [];
afterEach(() => { for (const root of roots.splice(0)) removeTempDirSync(root); });

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

it("the packaged smoke's fixture module builds from this checkout, seeds and issues the reader's view, and reaches the staged-runtime checks", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "smoke-fixture-"));
  roots.push(root);
  const server = path.join(root, "server"), model = path.join(root, "model");
  const asset = Buffer.from("fixture model bytes");
  write(path.join(model, "model.bin"), asset);
  write(path.join(server, "memory/worker.js"), "// never started: the probe stops at the platform check\n");
  write(path.join(server, "node_modules/@huggingface/transformers/package.json"), JSON.stringify({ name: "@huggingface/transformers", version: "0.0.0-fixture" }));
  write(path.join(server, "memory-model-manifest.json"), JSON.stringify({ runtimeVersion: "0.0.0-fixture",
    files: [{ path: "model.bin", bytes: asset.length, sha256: createHash("sha256").update(asset).digest("hex") }] }));
  write(path.join(server, "memory-runtime-manifest.json"), JSON.stringify({ platform: "fixture-os", arch: process.arch, packages: [] }));
  const run = spawnSync(process.execPath, [path.join(checkout, "scripts/smoke-memory-packaged.mjs"), "--server-directory", server,
    "--runtime", process.execPath, "--model-directory", model], { cwd: checkout, encoding: "utf8", timeout: 240000, env: { ...process.env, TMPDIR: root } });
  const said = `${run.stderr}\n${run.stdout}`;
  expect(run.status, said).not.toBe(0);
  expect(said, "The smoke's fixture never reached the staged-runtime checks").toMatch(/AssertionError[^\n]*: Staged runtime platform mismatch/);
}, 300000);
