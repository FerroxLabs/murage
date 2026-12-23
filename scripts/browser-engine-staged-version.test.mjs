// The engine Murage stages for linux-x64 is the pinned vendor build of agent-browser 0.45.0, and Murage's own launch
// check accepts what it prints. Real path: scripts/prepare-browser.mjs releaseBytes (the pinned size and SHA-256 check
// stageBrowserTarget runs) over a fixture cache, then the staged executable itself.
// Runs only where MURAGE_BROWSER_ENGINE_FIXTURE_CACHE holds the official release assets under their asset names
// (no network here); otherwise it skips.
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { releaseBytes } from "./prepare-browser.mjs";
import { browserBundleSpec } from "../server/browser-bundle-release.ts";
import { agentBrowserVersionOutputAccepted, resolveAgentBrowserReleaseAsset } from "../server/browser-engine-release.ts";
import { safeWipeSync } from "../server/testing/safe-wipe.mjs";

const cache = process.env.MURAGE_BROWSER_ENGINE_FIXTURE_CACHE;
const seeded = Boolean(cache) && existsSync(join(cache, browserBundleSpec("linux-x64").engine.asset));
const scratch = mkdtempSync(join(tmpdir(), "engine-staged-"));
afterAll(() => safeWipeSync(scratch));

describe.skipIf(process.platform !== "linux" || process.arch !== "x64" || !seeded)("staged linux-x64 engine", () => {
  it("is agent-browser 0.45.0 (vendor omb.1) and passes Murage's launch check", async () => {
    const spec = browserBundleSpec("linux-x64");
    const bytes = await releaseBytes(spec.engine, cache);
    const engine = join(scratch, "agent-browser");
    writeFileSync(engine, bytes);
    chmodSync(engine, 0o755);
    const output = execFileSync(engine, ["--version"], { encoding: "utf8", timeout: 20_000, env: { PATH: "/usr/bin:/bin", HOME: scratch } }).trim();
    expect(output).toBe("agent-browser 0.45.0");
    expect(spec.engine.version).toBe("0.45.0-omb.1");
    expect(agentBrowserVersionOutputAccepted(output, resolveAgentBrowserReleaseAsset("linux", "x64", false))).toBe(true);
  });
});
