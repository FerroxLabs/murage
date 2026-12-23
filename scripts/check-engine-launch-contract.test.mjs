// The vendor smoke's launch contract (q1026-browserlaunch, MAIN-RULING :15647 (d)) run against stand-in engines: it
// passes the two shapes Murage handles (0.36 starts Chrome for get cdp-url, 0.45 refuses with ENGINE_NOT_LAUNCHED)
// and fails an engine that answers a fresh session any other way, so the next engine bump fails the vendor smoke.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkEngineLaunchContract } from "./check-engine-launch-contract.mjs";
import { ENGINE_NOT_LAUNCHED } from "../server/browser-engine-error.ts";

const dirs = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
/** A stand-in engine CLI with one session's Chrome state in a file. Run by node itself (process.execPath), never as a
 * shebang script, so the Windows CI leg executes it too (ASTRA :15735, MAIN-RULING :15745 (1)(b)). */
function engine({ cdpLaunches = false, refusal = ENGINE_NOT_LAUNCHED, urlLaunches = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "launch-contract-fixture-"));
  dirs.push(dir);
  const script = join(dir, "engine.cjs");
  writeFileSync(script, `const fs = require("node:fs"); const state = ${JSON.stringify(join(dir, "launched"))};
const [, , , ...args] = process.argv; const say = (v) => process.stdout.write(JSON.stringify(v) + "\\n");
const launched = () => fs.existsSync(state);
if (args[0] === "close") { fs.rmSync(state, { force: true }); say({ success: true, data: { closed: true }, error: null }); process.exit(0); }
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
