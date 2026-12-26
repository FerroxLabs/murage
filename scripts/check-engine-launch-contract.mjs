// check-engine-launch-contract.mjs <engine-binary> [<engine-args>...]
// The vendor smoke's launch contract (q1026-browserlaunch, MAIN-RULING :15647 (d)). Murage asks the engine for Chrome's
// DevTools address before the bot's first step (browser-document-guard.ts). 0.36 started
// Chrome for that; 0.45 refuses with ENGINE_NOT_LAUNCHED, and the relay then starts Chrome
// with `get url` and ask again. A new engine that does anything else on a fresh session fails here, on its own runner,
// before it can ship. Uses its own session in a fresh socket folder and closes it.
// The arm64 runners have no Chrome: there, and only there, the part that needs one is reported as not run.
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ENGINE_NOT_LAUNCHED } from "../server/browser-engine-error.ts";

const NO_CHROME_TARGETS = ["linux-arm64", "linux-musl-arm64"];
const chromeOnPath = (path = "") => path.split(delimiter).some((dir) =>
  dir && ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"].some((name) => existsSync(join(dir, name))));

/** Runs the contract on `bin` (with `pre` before every command, e.g. an engine script run by node); returns the failures (empty = holds). */
export function checkEngineLaunchContract(bin, env = process.env, pre = []) {
  const dir = mkdtempSync(join(tmpdir(), "engine-launch-contract-"));
  const runEnv = { ...env, AGENT_BROWSER_SESSION: "launch-contract", AGENT_BROWSER_SOCKET_DIR: dir };
  const run = (...args) => {
    const out = spawnSync(bin, [...pre, "--json", ...args], { env: runEnv, cwd: dir, encoding: "utf8", timeout: 120_000, windowsHide: true });
    let reply = null;
    try { reply = JSON.parse((out.stdout ?? "").trim().split("\n").pop() ?? ""); } catch { /* not JSON */ }
    console.log(`${args.join(" ")}: exit ${out.status} ${(out.stdout ?? "").trim().split("\n").pop()?.replace(/wss?:\/\/\S+?(?=")/gu, "ws://<address>") ?? ""}`);
    return { status: out.status, reply };
  };
  const address = (r) => r.status === 0 && typeof r.reply?.data?.cdpUrl === "string" && /^wss?:\/\//u.test(r.reply.data.cdpUrl);
  const failures = [];
  try {
    const fresh = run("get", "cdp-url");
    if (!address(fresh) && !(fresh.status !== 0 && fresh.reply?.error === ENGINE_NOT_LAUNCHED))
      failures.push(`fresh get cdp-url must give the address or fail with exactly "${ENGINE_NOT_LAUNCHED}" (got exit ${fresh.status}, error ${JSON.stringify(fresh.reply?.error)})`);
    const launch = run("get", "url");
    const target = env.LAUNCH_CONTRACT_TARGET;
    if (NO_CHROME_TARGETS.includes(target) && !chromeOnPath(env.PATH) && launch.status !== 0
      && launch.reply?.error?.startsWith("engine_not_installed: Auto-launch failed: Chrome not found.")) {
      const line = `launch contract not run: no Chrome on this runner (${target})`;
      console.log(`::warning title=Not run::${line}`);
      if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `- ${line}\n`);
    } else {
      if (launch.status !== 0) failures.push(`get url must start Chrome (exit ${launch.status}, error ${JSON.stringify(launch.reply?.error)})`);
      const after = run("get", "cdp-url");
      if (!address(after)) failures.push(`get cdp-url after get url must give the address (exit ${after.status}, error ${JSON.stringify(after.reply?.error)})`);
    }
  } finally {
    run("close");
    rmSync(dir, { recursive: true, force: true });
  }
  return failures;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const bin = process.argv[2];
  if (!bin) { console.error("usage: node scripts/check-engine-launch-contract.mjs <engine-binary> [<engine-args>...]"); process.exit(2); }
  const failures = checkEngineLaunchContract(bin, process.env, process.argv.slice(3));
  for (const failure of failures) console.log(`FAIL launch contract: ${failure}`);
  process.exit(failures.length ? 1 : 0);
}
