// The vendor smoke's launch contract (q1026-browserlaunch, MAIN-RULING :15647 (d)) run against stand-in engines: it
// passes the two shapes Murage handles (0.36 starts Chrome for get cdp-url, 0.45 refuses with ENGINE_NOT_LAUNCHED)
// and fails an engine that answers a fresh session any other way, so the next engine bump fails the vendor smoke.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { checkEngineLaunchContract } from "./check-engine-launch-contract.mjs";
import { ENGINE_NOT_LAUNCHED } from "../server/browser-engine-error.ts";

const dirs = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
/** A stand-in engine CLI with one session's Chrome state in a file. Run by node itself (process.execPath), never as a
 * shebang script, so the Windows CI leg executes it too (ASTRA :15735, MAIN-RULING :15745 (1)(b)). */
function engine({ cdpLaunches = false, refusal = ENGINE_NOT_LAUNCHED, urlLaunches = true, urlError = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "launch-contract-fixture-"));
  dirs.push(dir);
  const script = join(dir, "engine.cjs");
  writeFileSync(script, `const fs = require("node:fs"); const state = ${JSON.stringify(join(dir, "launched"))};
const [, , , ...args] = process.argv; const say = (v) => process.stdout.write(JSON.stringify(v) + "\\n");
const launched = () => fs.existsSync(state);
if (args[0] === "close") { fs.rmSync(state, { force: true }); say({ success: true, data: { closed: true }, error: null }); process.exit(0); }
if (args.join(" ") === "get url" && ${JSON.stringify(urlError)}) { say({ success: false, data: null, error: ${JSON.stringify(urlError)} }); process.exit(1); }
if (args.join(" ") === "get url") { if (${urlLaunches}) fs.writeFileSync(state, "1"); say({ success: true, data: { url: "about:blank" }, error: null }); process.exit(0); }
if (args.join(" ") === "get cdp-url") {
  if (!launched() && ${cdpLaunches}) fs.writeFileSync(state, "1");
  if (launched()) { say({ success: true, data: { cdpUrl: "ws://127.0.0.1:9444/devtools/browser/fixture" }, error: null }); process.exit(0); }
  say({ success: false, data: null, error: ${JSON.stringify(refusal)} }); process.exit(1);
}
process.exit(2);
`);
  return script;
}
const check = (script) => checkEngineLaunchContract(process.execPath, process.env, [script]);

describe("engine launch contract (vendor smoke)", () => {
  it("holds for the 0.45 shape: fresh get cdp-url refuses with the relay's exact text, get url starts Chrome", () => {
    expect(ENGINE_NOT_LAUNCHED).toBe("Browser not launched"); // the real 0.45 reply, probe on the gate Mac (q1026-browserlaunch-r2/probe-mac-1.txt)
    expect(check(engine())).toEqual([]);
  });
  it("holds for the 0.36 shape: get cdp-url starts Chrome itself", () => {
    expect(check(engine({ cdpLaunches: true }))).toEqual([]);
  });
  it("fails an engine whose refusal text changed: the relay would no longer start Chrome", () => {
    const failures = check(engine({ refusal: "Browser is not running" }));
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain("fresh get cdp-url");
  });
  it("fails an engine whose get url does not start Chrome", () => {
    const failures = check(engine({ urlLaunches: false }));
    expect(failures).toEqual([expect.stringContaining("get cdp-url after get url")]);
  });
});

// The arm64 runners have no Chrome, so the engine cannot start one there. That is reported by name, never passed off
// as a held contract, and only for those two targets with exactly the engine's "Chrome not found" reply.
describe("engine launch contract on a runner without Chrome", () => {
  const noChrome = "engine_not_installed: Auto-launch failed: Chrome not found. Checked:\n  - System Chrome installations";
  /** A runner environment with its own PATH and job summary file. */
  function runner(target) {
    const dir = mkdtempSync(join(tmpdir(), "launch-contract-runner-"));
    dirs.push(dir);
    return { dir, summary: join(dir, "summary.md"), env: { ...process.env, PATH: dir, Path: dir, LAUNCH_CONTRACT_TARGET: target, GITHUB_STEP_SUMMARY: join(dir, "summary.md") } };
  }
  const script = fileURLToPath(new URL("./check-engine-launch-contract.mjs", import.meta.url));
  const cli = (env, fixture) => spawnSync(process.execPath, [script, process.execPath, fixture], { env, encoding: "utf8" });

  it.each(["linux-arm64", "linux-musl-arm64"])("%s: exits 0 and names the contract as not run", (target) => {
    const { env, summary } = runner(target);
    const out = cli(env, engine({ urlError: noChrome }));
    const line = `launch contract not run: no Chrome on this runner (${target})`;
    expect(out.status).toBe(0);
    expect(out.stdout).toContain(`::warning title=Not run::${line}`);
    expect(existsSync(summary) && readFileSync(summary, "utf8")).toBe(`- ${line}\n`);
  });
  it.each(["linux-x64", "linux-musl-x64", "darwin-arm64", "darwin-x64", "win32-x64", ""])("%s: a missing Chrome still fails", (target) => {
    const { env, summary } = runner(target);
    const out = cli(env, engine({ urlError: noChrome }));
    expect(out.status).toBe(1);
    expect(out.stdout).toContain("FAIL launch contract: get url must start Chrome");
    expect(existsSync(summary)).toBe(false);
  });
  it("arm64 with a Chrome on PATH still fails", () => {
    const { dir, env } = runner("linux-arm64");
    writeFileSync(join(dir, "chromium"), "");
    expect(cli(env, engine({ urlError: noChrome })).status).toBe(1);
  });
  it("arm64 still fails on any other get url error", () => {
    const { env } = runner("linux-arm64");
    expect(cli(env, engine({ urlError: "engine_not_installed: Auto-launch failed: Chrome exited early" })).status).toBe(1);
  });
  it("arm64 still holds the fresh reply to the contract", () => {
    const { env } = runner("linux-arm64");
    const out = cli(env, engine({ urlError: noChrome, refusal: "Browser is not running" }));
    expect(out.status).toBe(1);
    expect(out.stdout).toContain("FAIL launch contract: fresh get cdp-url");
  });
  it("the vendor smoke names its target to the check", () => {
    const smoke = readFileSync(join(dirname(script), "smoke-browser-vendor.sh"), "utf8");
    expect(smoke).toContain('LAUNCH_CONTRACT_TARGET="$TARGET" node "$REPO/scripts/check-engine-launch-contract.mjs" "$NBIN"');
  });
});
