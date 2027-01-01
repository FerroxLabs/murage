// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// H71 (Sean 10-28): Diagnostics shows "Extra protection on this computer: On / Not available" and never the word sandbox.
// W1 boots the real index.ts and reads the route Diagnostics reads; this container ships no verified cage helper, so the honest
// answer is "not-available". W2b boots it again with a read-only stand-in cage whose probe passes: a preload sets only the two
// seams a stand-in needs (where the helper is, and the filter pin it carries), and the server's own start-up probe runs it, so
// the route answers "checking" during the probe and "on" after it passes. Other rows exercise the platform state in process.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { hostPowerDeps, hostPowerProbeDeps, probeHostPowerEnvironment, resetHostPowerGapForTests, resetSeatbeltSelectionsForTests, SEATBELT_POWER_PROFILE, selectSeatbeltProfile } from "./host-power.ts";
import * as procs from "./procs.ts";
import * as diagnostics from "../electron/diagnostics.mjs";
import { freePortBlock } from "./testing/ports.ts";
import { removeTempDir, removeTempDirSync, waitForExit } from "./testing/cleanup.ts";

// The Windows containment addon: the real lookup unless a test puts a stand-in here (as server/host-power.test.ts does).
const addonState = vi.hoisted(() => ({ addon: undefined as unknown }));
vi.mock("./engine-exclusion.ts", async (original) => {
  const actual = await original<typeof import("./engine-exclusion.ts")>();
  return { ...actual, loadExclusionAddon: () => (addonState.addon === undefined ? actual.loadExclusionAddon() : addonState.addon) };
});

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const dirs: string[] = [];
const realDeps = { ...hostPowerDeps };
const realProbeDeps = { ...hostPowerProbeDeps };
afterEach(() => {
  Object.assign(hostPowerDeps, realDeps);
  Object.assign(hostPowerProbeDeps, realProbeDeps);
  resetHostPowerGapForTests();
  resetSeatbeltSelectionsForTests();
  addonState.addon = undefined;
  for (const dir of dirs.splice(0)) removeTempDirSync(dir);
});

/** What the route reads; a build with no protection line at all (the 0-hit defect) answers "no line", so it fails at the state
 *  assertion, not with a TypeError. */
const extraProtection = (): string => { const read = (procs as Record<string, unknown>).extraProtection; return typeof read === "function" ? read() : "no line"; };
const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
/** Stand-in cage files the helper checks accept: bwrap is `script`, the filter's bytes are its pin. */
function writeCage(dir: string, script: string, mode: { bwrap: number; file: number }): string {
  const bwrap = `#!/bin/sh\n${script}\n`, bpf = Buffer.alloc(8), pin = sha256(bpf);
  writeFileSync(join(dir, "bwrap"), bwrap); chmodSync(join(dir, "bwrap"), mode.bwrap);
  writeFileSync(join(dir, "murage-power.bpf"), bpf); chmodSync(join(dir, "murage-power.bpf"), mode.file);
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ schema: 1, target: `linux-${process.arch}`, executable: "bwrap", binarySha256: sha256(bwrap), filters: { "murage-power.bpf": { sha256: pin } } }));
  chmodSync(join(dir, "manifest.json"), mode.file);
  return pin;
}
/** A stand-in cage for the in-process rows. */
function standInCage(script: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "murage-xprot-")));
  dirs.push(dir);
  const pin = writeCage(dir, script, { bwrap: 0o755, file: 0o644 });
  Object.assign(hostPowerDeps, { platform: () => "linux" as const, arch: () => process.arch, geteuid: () => 1000, getegid: () => 1000, helperDir: () => dir, writable: () => false, powerFilterSha256: () => pin });
  return dir;
}

/** Boot the real server/index.ts on a free port (desktop surface proof), with `nodeArgs` before it; `use` reads its routes. */
async function bootDesktopServer(nodeArgs: string[], use: (get: (path: string) => Promise<{ status: number; text: string }>, port: number, surfacePin: string, home: string) => Promise<void>): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), "murage-xprot-boot-")), data = join(home, "data"), staticDir = join(home, "static");
  mkdirSync(data); mkdirSync(join(staticDir, "assets"), { recursive: true });
  writeFileSync(join(staticDir, "index.html"), "<!doctype html><title>Diagnostics fixture</title>"); writeFileSync(join(staticDir, "assets/test.css"), "body{}");
  writeFileSync(join(data, "config.json"), JSON.stringify({ engineDiscovery: "explicit", instances: {} }));
  const port = await freePortBlock([0, 1]), surfacePin = "x".repeat(64);
  const headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": surfacePin };
  let child: ChildProcess | undefined, stderr = "";
  const get = async (path: string) => { const response = await fetch(`http://127.0.0.1:${port}${path}`, { headers }); return { status: response.status, text: await response.text() }; };
  try {
    const env: NodeJS.ProcessEnv = { HOME: home, MURAGE_DATA_DIR: data, MURAGE_STATIC_DIR: staticDir, MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1), MURAGE_DEV_DESKTOP_SECRET: surfacePin, PATH: process.env.PATH };
    child = spawn(process.execPath, [...nodeArgs, join(root, "server/index.ts")], { cwd: root, env, stdio: ["ignore", "ignore", "pipe"] });
    child.stderr!.on("data", (chunk) => { stderr += chunk; });
    await expect.poll(async () => { if (child!.exitCode !== null) throw new Error(stderr); try { return (await get("/api/health")).status; } catch { return 0; } }, { timeout: 30000 }).toBe(200);
    await use(get, port, surfacePin, home);
  } finally {
    if (child && child.exitCode === null) { child.kill("SIGTERM"); await waitForExit(child, 10000); }
    await removeTempDir(home);
  }
}

it.skipIf(process.platform !== "linux")("W1 a booted desktop reports unavailable protection when no helper is installed", async () => {
  const preload = `import { hostPowerDeps } from ${JSON.stringify(pathToFileURL(join(root, "server/host-power.ts")).href)}; hostPowerDeps.helperDir = () => null;`;
  await bootDesktopServer(["--import", "data:text/javascript," + encodeURIComponent(preload)], async (get, port, surfacePin, home) => {
    const answer = await get("/api/diagnostics/protection");
    expect(answer.text).not.toMatch(/sandbox/i);
    expect.soft({ status: answer.status, body: answer.status === 200 ? JSON.parse(answer.text) : answer.text }).toEqual({ status: 200, body: { extraProtection: "not-available" } });
    // The exported report reads the same route the way electron/main.mjs gatherDiagnostics does (readExtraProtection), and prints the line.
    const read = (diagnostics as Record<string, unknown>).readExtraProtection as undefined | ((options: { port: number; surfaceSecret: string }) => Promise<string | null>);
    const exported = diagnostics.buildDiagnosticsReport({ extraProtection: read ? await read({ port, surfaceSecret: surfacePin }) : null, now: "2026-12-10T00:00:00.000Z", homeDir: home });
    expect.soft(exported.split("\n").filter((line: string) => line.startsWith("Extra protection on this computer"))).toEqual(["Extra protection on this computer: Not available"]);
  });
}, 60000);

it.skipIf(process.platform !== "linux")("W2b booted Diagnostics answers 'checking' during the start-up probe and 'on' after it passes", async () => {
  // Read-only helper files (the server's own writable/root-owner check applies unchanged); the probe runs this bwrap for real.
  const cage = realpathSync(mkdtempSync(join(tmpdir(), "murage-xprot-cage-")));
  dirs.push(cage);
  const pin = writeCage(cage, `dir="\${0%/*}"
: > "$dir/probe-started"
while [ ! -f "$dir/probe-answer" ]; do [ -d "$dir" ] || exit 1; sleep 0.02; done`, { bwrap: 0o555, file: 0o444 });
  const preload = join(cage, "..", `${cage.split("/").pop()}-preload.mjs`);
  writeFileSync(preload, `import { hostPowerDeps } from ${JSON.stringify(pathToFileURL(join(root, "server/host-power.ts")).href)};\nhostPowerDeps.helperDir = () => ${JSON.stringify(cage)};\nhostPowerDeps.powerFilterSha256 = () => ${JSON.stringify(pin)};\n`);
  try {
    await bootDesktopServer(["--import", pathToFileURL(preload).href], async (get) => {
      const readProtection = async () => {
        const answer = await get("/api/diagnostics/protection");
        return { status: answer.status, body: answer.status === 200 ? JSON.parse(answer.text) : answer.text };
      };
      await expect.poll(() => existsSync(join(cage, "probe-started"))).toBe(true);
      expect.soft(await readProtection()).toEqual({ status: 200, body: { extraProtection: "checking" } });
      writeFileSync(join(cage, "probe-answer"), "");
      await expect.poll(readProtection, { timeout: 15000 }).toEqual({ status: 200, body: { extraProtection: "on" } });
    });
  } finally { rmSync(preload, { force: true }); }
}, 60000);

it.skipIf(process.platform !== "linux")("W2 a computer whose probe passes is 'checking' until the probe answers, then 'on'", async () => {
  standInCage("exit 0");
  expect(extraProtection()).toBe("checking");
  expect(await probeHostPowerEnvironment()).toBeNull();
  expect(extraProtection()).toBe("on");
});

it.skipIf(process.platform !== "linux")("W3 a computer that refuses the namespace is 'not-available'", async () => {
  standInCage(`echo "bwrap: Creating new namespace failed: Operation not permitted" >&2; exit 1`);
  expect(await probeHostPowerEnvironment()).toMatchObject({ cause: expect.any(String) });
  expect(extraProtection()).toBe("not-available");
});

it.skipIf(process.platform !== "linux")("W4 an install whose helper is missing is 'not-available', never 'checking'", () => {
  Object.assign(hostPowerDeps, { platform: () => "linux" as const, helperDir: () => null });
  expect(extraProtection()).toBe("not-available");
});

it.skipIf(process.platform === "win32")("W5 a Mac is 'on' with the system tool the profile needs and 'not-available' without it", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "murage-xprot-mac-")));
  dirs.push(dir);
  writeFileSync(join(dir, "sandbox-exec"), "");
  Object.assign(hostPowerDeps, { platform: () => "darwin" as const, sandboxExec: join(dir, "sandbox-exec") });
  expect(extraProtection()).toBe("on");
  hostPowerDeps.sandboxExec = join(dir, "missing");
  expect(extraProtection()).toBe("not-available");
});

it.skipIf(process.platform === "win32")("W5b a Mac where macOS rejected every rule set of the power profile is 'not-available'", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "murage-xprot-mac-")));
  dirs.push(dir);
  writeFileSync(join(dir, "sandbox-exec"), "");
  Object.assign(hostPowerDeps, { platform: () => "darwin" as const, sandboxExec: join(dir, "sandbox-exec") });
  hostPowerProbeDeps.runSync = () => ({ code: 65, stderr: "sandbox-exec: invalid profile" });
  // The selector every wrapped Mac launch runs (planHostPower): each rule set is probed and rejected.
  expect(selectSeatbeltProfile(SEATBELT_POWER_PROFILE).profile).toBeNull();
  expect(extraProtection()).toBe("not-available");
});

it.skipIf(process.platform === "win32")("W6 Windows is 'on' with the engine containment this build can apply and 'not-available' without it", async () => {
  // The test setup loads procs.ts before this file's addon stand-in exists: read the route's function from a fresh module graph.
  vi.resetModules();
  const [freshPower, freshProcs] = await Promise.all([import("./host-power.ts"), import("./procs.ts")]);
  const read = (): string => { const fn = (freshProcs as Record<string, unknown>).extraProtection; return typeof fn === "function" ? fn() : "no line"; };
  freshPower.hostPowerDeps.platform = () => "win32";
  addonState.addon = { jobCreate: () => 1, jobAssign: () => true };
  expect(read()).toBe("on");
  addonState.addon = null;
  expect(read()).toBe("not-available");
});
