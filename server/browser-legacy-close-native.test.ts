// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Native close proof for the pinned panel engine on THIS machine's target (linux-x64 on Hetzner, darwin-arm64 on a Mac,
// win32-x64 on Windows). The real pinned engine starts its daemon, then Murage's production close
// (closeOwnedBrowser -> closeLegacyPanel, chosen by CLOSE_PROTOCOL) must close it and the daemon must exit.
// The engine bytes come through scripts/prepare-browser.mjs releaseBytes (the pinned size and SHA-256 check) from
// MURAGE_BROWSER_ENGINE_FIXTURE_CACHE; without the asset there it skips. Admission uses the test seam because the
// resolver's bundle admission also needs the pinned Chrome; the version check, protocol row, socket close and
// daemon exit are all real.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
// @ts-expect-error prepare-browser.mjs is JavaScript build support without declarations.
import { releaseBytes } from "../scripts/prepare-browser.mjs";
import { browserBundleSpec } from "./browser-bundle-release.ts";
import { closeCapability, closeCapabilitySeam, verifyAgentBrowserBinary, type AgentBrowserSpec } from "./browser-engine.ts";
import { resolveAgentBrowserReleaseAsset } from "./browser-engine-release.ts";
import { closeOwnedBrowser } from "./browser-owned-close.ts";
import { builtAddonPath, useRealExclusion } from "./testing/engine-exclusion-fake.ts";
import { safeWipeSync } from "./testing/safe-wipe.mjs";

const target = `${process.platform}-${process.arch}`;
const cache = process.env.MURAGE_BROWSER_ENGINE_FIXTURE_CACHE;
const asset = ["linux-x64", "darwin-arm64", "win32-x64"].includes(target) ? browserBundleSpec(target).engine : null;
const seeded = Boolean(cache && asset) && existsSync(join(cache!, asset!.asset));
// Long path: the close path compares the engine path with the process table's image path (an 8.3 temp dir would not match).
const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "legacy-close-native-")));
const sockets: string[] = [];
let restoreAddon: (() => void) | undefined;
afterAll(() => { restoreAddon?.(); safeWipeSync(scratch); for (const dir of sockets) safeWipeSync(dir); });
function alive(pid: number): boolean {
  if (process.platform === "win32") return execFileSync("tasklist", ["/FI", `PID eq ${pid}`, "/NH"], { encoding: "utf8" }).includes(` ${pid} `);
  // An exited daemon nobody reaps (a container init) is a zombie: gone, as the close path's own identity check counts it.
  if (process.platform === "linux") {
    try { return readFileSync(`/proc/${pid}/stat`, "utf8").split(")").pop()!.trim().split(/\s+/u)[0] !== "Z"; } catch { return false; }
  }
  try { process.kill(pid, 0); return true; } catch { return false; }
}
// Close returns once the daemon's identity is gone; its process entry can outlive that by a moment while the kernel tears it down.
async function exited(pid: number): Promise<boolean> {
  for (let i = 0; i < 40 && alive(pid); i++) await new Promise(done => setTimeout(done, 50));
  return !alive(pid);
}

describe.skipIf(!seeded)(`pinned ${target} panel engine`, () => {
  it("closes through Murage's production legacy close and its daemon exits", async () => {
    // macOS and Windows read the process table through the native addon; the suite's stand-in (server/testing/setup.ts) lists no
    // engine at all, so the close path must see the real build (pnpm build:engine-exclusion), as a packaged app does.
    if (process.platform !== "linux") {
      const built = builtAddonPath();
      expect(built, "build the engine-exclusion addon first (pnpm build:engine-exclusion)").not.toBeNull();
      restoreAddon = useRealExclusion(built!);
    }
    const engine = resolve(scratch, process.platform === "win32" ? "agent-browser.exe" : "agent-browser");
    writeFileSync(engine, await releaseBytes(asset!, cache));
    chmodSync(engine, 0o755);
    // Unix sockets have a ~104-byte path limit (a macOS temp dir alone is ~50), so the socket dir is short, as production makes it
    // (browser-engine.ts: /tmp/mb-<id>; "scratch" lets safe-wipe remove it); Windows uses a port file under the scratch dir.
    const sock = process.platform === "win32" ? join(scratch, "sock") : mkdtempSync("/tmp/mb-scratch-");
    if (process.platform === "win32") mkdirSync(sock, { mode: 0o700 }); else { chmodSync(sock, 0o700); sockets.push(sock); }
    const env: Record<string, string> = { HOME: join(scratch, "home"), USERPROFILE: join(scratch, "home"), PATH: process.env.PATH ?? "",
      AGENT_BROWSER_SESSION: "panel", AGENT_BROWSER_SOCKET_DIR: sock, AGENT_BROWSER_CONTROL_TOKEN: randomBytes(32).toString("hex") };
    for (const name of ["SystemRoot", "TEMP", "TMP", "LOCALAPPDATA"]) if (process.env[name]) env[name] = process.env[name]!;
    mkdirSync(env.HOME);
    const spec: AgentBrowserSpec = { command: engine, args: [], env };
    // The real version check Murage runs before it trusts an engine.
    await verifyAgentBrowserBinary(engine, env);
    const s = statSync(engine);
    const [platform, arch] = target.split("-");
    vi.spyOn(closeCapabilitySeam, "admission").mockReturnValue({ path: engine, stamp: `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`,
      asset: resolveAgentBrowserReleaseAsset(platform as NodeJS.Platform, arch, false)! });
    // Start the daemon the way a panel session does (stream status needs no Chrome).
    execFileSync(engine, ["stream", "status"], { env, cwd: scratch, timeout: 30_000, windowsHide: true, stdio: "ignore" });
    const pid = Number(readFileSync(join(sock, "panel.pid"), "utf8"));
    expect(Number.isSafeInteger(pid) && pid > 0 && alive(pid)).toBe(true);
    try {
      await expect(closeOwnedBrowser(spec, pid)).resolves.toBeUndefined();
      expect(await exited(pid)).toBe(true);
      expect(closeCapability(spec)).toEqual({ cap: "legacy-v1" });
    } finally {
      if (alive(pid)) try { process.kill(pid); } catch { /* already gone */ }
    }
  }, 60_000);
});
