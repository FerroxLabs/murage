import { prepareWindowsAnchorFixture } from "../testing/windows-anchor-fixture.ts";
// Owner: sc-safety (digest and launch identity); CLI admission is owned by the Claude driver.
import { afterEach, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync, symlinkSync, renameSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import * as qualification from "./claude-s2-qualification.ts";
import * as close from "../anchor-settle.ts";
import { resolveCliSpawn } from "../env-path.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) removeTempDirSync(root); });
function artifact() {
  prepareWindowsAnchorFixture();
  const root = mkdtempSync(join(tmpdir(), "native-identity-")); roots.push(root);
  const file = join(root, "cli"), bytes = Buffer.from("\x7fELFfixture-native");
  writeFileSync(file, bytes);
  const receipt = { platform: process.platform, arch: process.arch, version: "0.0.1", build: createHash("sha256").update(bytes).digest("hex"), evidence: "isolated-native-receipt" };
  return { root, file, bytes, receipt };
}
it("A-F3e native digest refuses a symlink descriptor", async () => {
  const { root, file } = artifact(), link = join(root, "link"); symlinkSync(file, link);
  expect(await qualification.claudeS2NativeBuild(link)).toBeNull();
  expect(await qualification.prepareClaudeS2NativeBuild(link)).toBeNull();
});
it("an npm launcher stays runnable without qualifying as a native engine", async () => {
  const { root } = artifact();
  const dir = join(root, "node_modules", "fixture");
  mkdirSync(dir, { recursive: true });
  const script = join(dir, "cli.cjs");
  writeFileSync(script, '#!/usr/bin/env node\nprocess.stdout.write(process.argv[2]);', { mode: 0o755 });
  const shim = join(root, process.platform === "win32" ? "fixture.cmd" : "fixture");
  if (process.platform === "win32") writeFileSync(shim, '@node "%~dp0\\node_modules\\fixture\\cli.cjs" %*\r\n');
  else symlinkSync(script, shim);
  expect(await qualification.prepareClaudeS2NativeBuild(shim)).toBeNull();
  const launch = resolveCliSpawn(shim, ["started"]);
  expect(execFileSync(launch.command, launch.args, { encoding: "utf8", windowsHide: true })).toBe("started");
});
it("A-F3f invalidation during a hash discards the result and launch identity rejects rename-over", async () => {
  const { root, file, receipt } = artifact();
  const api = qualification as typeof qualification & {
    invalidateClaudeS2NativeBuild?: (file: string) => void;
    claudeS2QualifiedCliNow?: (...args: Parameters<typeof qualification.claudeS2QualifiedCli>) => boolean;
  };
  expect(api.invalidateClaudeS2NativeBuild).toBeTypeOf("function");
  expect(api.claudeS2QualifiedCliNow).toBeTypeOf("function");
  const pending = qualification.prepareClaudeS2NativeBuild(file);
  api.invalidateClaudeS2NativeBuild!(file);
  expect(await pending).toBeNull();
  expect(api.claudeS2QualifiedCliNow!(file, receipt.version, {}, receipt.platform, receipt.arch, [receipt])).toBe(false);
  await qualification.prepareClaudeS2NativeBuild(file);
  expect(api.claudeS2QualifiedCliNow!(file, receipt.version, {}, receipt.platform, receipt.arch, [receipt])).toBe(true);
  const replacement = join(root, "replacement"); writeFileSync(replacement, "\x7fELFother-native"); renameSync(replacement, file);
  expect(api.claudeS2QualifiedCliNow!(file, receipt.version, {}, receipt.platform, receipt.arch, [receipt])).toBe(false);
});

it("A-F3e rename-over between descriptor stats discards the digest", async () => {
  const { root, file } = artifact();
  const replacement = join(root, "replacement"); writeFileSync(replacement, "\x7fELFother-native");
  if (process.platform === "win32") {
    // The Windows handle denies rename until close. Replace immediately before the final path check.
    const settle = close.settleLoop;
    const spy = vi.spyOn(close, "settleLoop").mockImplementationOnce(async poll => {
      const closed = await settle(poll);
      if (closed) renameSync(replacement, file);
      return closed;
    });
    try {
      expect(await qualification.claudeS2NativeBuild(file)).toBeNull();
      expect(spy).toHaveResolvedWith(true);
    } finally { spy.mockRestore(); }
    return;
  }
  const fsPromises = await import("node:fs/promises");
  const probe = await fsPromises.open(file, "r");
  const prototype = Object.getPrototypeOf(probe);
  await probe.close();
  const realStat = prototype.stat;
  let stats = 0;
  const spy = vi.spyOn(prototype, "stat").mockImplementation(async function (this: unknown, ...args: unknown[]) {
    if (++stats === 2) renameSync(replacement, file);
    return Reflect.apply(realStat, this, args);
  });
  try { expect(await qualification.claudeS2NativeBuild(file)).toBeNull(); }
  finally { spy.mockRestore(); }
});
