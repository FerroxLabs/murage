// q1024-memgate: REAL-PROCESS witness of the stop measurement (stop-probe.mjs). node stop-selfcheck.mjs  (exits 1 with the failing line)
import { spawn } from "node:child_process";
import assert from "node:assert";
import { livePids, measureStop } from "./stop-probe.mjs";
// the line in the message is the CALLER's real line, read from the stack (never a hand-written number); the first argument is kept only so old call sites read the same
const fail = (_line, msg) => { const at = new Error().stack.split("\n")[2].match(/stop-selfcheck\.mjs:(\d+)/); throw new assert.AssertionError({ message: `${msg} (stop-selfcheck.mjs:${at ? at[1] : "?"})` }); };
// a parent with 2 helpers: one ends at once on SIGTERM, one ignores SIGTERM for 6 s (the controller would SIGKILL it at 5 s); the parent itself exits at once
const parentSrc = `const { spawn } = require("node:child_process");
const quick = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>process.exit(0));setInterval(()=>{},1000)"], { stdio: "ignore" });
const slow = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>setTimeout(()=>process.exit(0),6000));setInterval(()=>{},1000)"], { stdio: "ignore" });
process.on("SIGTERM", () => { quick.kill("SIGTERM"); slow.kill("SIGTERM"); setTimeout(() => process.exit(0), 400); });
setInterval(() => {}, 1000);`;
const start = async (src) => { const p = spawn(process.execPath, ["-e", src], { stdio: "ignore" }); await new Promise((r) => setTimeout(r, 800)); return p; };
const a = await measureStop(await start(parentSrc));
if (a.helpers !== 2) fail(14, `expected 2 helpers, saw ${a.helpers}`);
if (a.leftover !== 0) fail(15, `helper left over: ${a.leftover}`);
if (!(a.maxGoneMs >= 5500)) fail(16, `the slow helper's own exit time was not measured (maxGoneMs=${a.maxGoneMs})`);
if (!(a.minGoneMs < 300)) fail(17, `the quick helper was stamped with the parent's later exit time, not its own (minGoneMs=${a.minGoneMs})`);
// a helper that outlives the measurement window is reported as leftover (never SIGKILLed by the probe's accounting: the window is 1 s here)
const b = await measureStop(await start(parentSrc), { maxMs: 1000 });
if (b.leftover !== 1) fail(20, `a still-running helper was not reported (leftover=${b.leftover})`);
// a helper started DURING shutdown (the parent spawns one on SIGTERM) is seen too
const lateSrc = `const { spawn } = require("node:child_process");
process.on("SIGTERM", () => { spawn(process.execPath, ["-e", "setTimeout(()=>process.exit(0),1500)"], { stdio: "ignore" }); setTimeout(() => process.exit(0), 100); });
setInterval(() => {}, 1000);`;
const c = await measureStop(await start(lateSrc));
if (c.helpers !== 1 || c.maxGoneMs < 1300) fail(26, `a helper started during shutdown was missed or its own exit time not measured (helpers=${c.helpers}, maxGoneMs=${c.maxGoneMs})`);
// a helper spawned at SIGTERM by a parent that exits AT ONCE (no poll can see it as a descendant) is still a stray, found by the pid baseline
const strayParent = `const { spawn } = require("node:child_process");
process.on("SIGTERM", () => { const c = spawn(process.execPath, ["-e", "setTimeout(()=>process.exit(0),3000)"], { stdio: "ignore", detached: true }); c.unref(); process.exit(0); });
setInterval(() => {}, 1000);`;
const base = livePids();
const d = await measureStop(await start(strayParent), { baseline: base, match: /process\.exit\(0\),3000/ });
if (d.strays !== 1) fail(33, `a helper that escaped the descendant polls was not reported (strays=${d.strays})`);
// a helper FORCED to die (the parent SIGKILLs it on SIGTERM, as the controller does after its 5 s grace, or a crash) is gone just as fast as a clean one:
// the /proc probe cannot tell, the child-exit preload (childexit-preload.mjs, run against a real parent process) can; a clean helper is not counted
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { summarize, unlogged } from "./exit-summary.mjs";
const here = dirname(fileURLToPath(import.meta.url));
const forcedRun = async (kill, rel = "memory/worker.mjs") => {
  const dir = mkdtempSync(join(tmpdir(), "mgce-")), file = join(dir, "childexit.jsonl");
  mkdirSync(join(dir, dirname(rel))); writeFileSync(join(dir, rel), "process.on('SIGTERM',()=>process.exit(0));setInterval(()=>{},1000)");
  const src = `const { spawn } = require("node:child_process");
const h = spawn(process.execPath, [${JSON.stringify(join(dir, rel))}], { stdio: "ignore" });
process.on("SIGTERM", () => { h.kill(${JSON.stringify(kill)}); setTimeout(() => process.exit(0), 300); });
setInterval(() => {}, 1000);`;
  const p = spawn(process.execPath, ["--import", pathToFileURL(join(here, "childexit-preload.mjs")).href, "-e", src], { stdio: "ignore", env: { ...process.env, CHILDEXIT_LOG: file } });
  await new Promise((r) => setTimeout(r, 800));
  const m = await measureStop(p);
  const s = { ...summarize(file), seenWorkers: m.workers }; rmSync(dir, { recursive: true, force: true }); return s;
};
const forced = await forcedRun("SIGKILL");
if (forced.seenWorkers !== 1) fail(0, `the probe did not see the memory worker by its command line (workers=${forced.seenWorkers})`);
if (forced.helpers !== 1 || forced.forced !== 1) fail(48, `a helper killed with SIGKILL was not reported as forced (helpers=${forced.helpers}, forced=${forced.forced})`);
// a SIGKILLed child that is NOT the memory worker is recorded in `others`, never counted as a forced worker
const clean = await forcedRun("SIGTERM");
if (clean.helpers !== 1 || clean.forced !== 0) fail(50, `a helper that ended on its own SIGTERM was counted as forced or lost (helpers=${clean.helpers}, forced=${clean.forced})`);
const other = await forcedRun("SIGKILL", "elsewhere/tool.mjs");
if (other.seenWorkers !== 0) fail(0, `a child that is not the memory worker was counted as one by the probe (workers=${other.seenWorkers})`);
if (other.helpers !== 0 || other.forced !== 0 || other.others.other !== 1) fail(0, `a SIGKILLed child that is not the memory worker was counted as a forced worker or lost (helpers=${other.helpers}, forced=${other.forced}, others=${JSON.stringify(other.others)})`);
// worker exit rows are matched by PID, never by count (Astra 2b6f5d9886): worker C exits cleanly BEFORE the stop (it has a row), worker A is hooked and has a row,
// worker B is started through `sh -c exec` (the hook sees `sh`, so its row says "other"): 2 rows for 2 workers seen at the stop, yet B has none
const missingDir = mkdtempSync(join(tmpdir(), "mgce-")), missingLog = join(missingDir, "childexit.jsonl");
mkdirSync(join(missingDir, "memory")); writeFileSync(join(missingDir, "memory", "worker.mjs"), "if (process.env.QUICK) process.exit(0); process.on('SIGTERM',()=>process.exit(0));setInterval(()=>{},1000)");
const w = JSON.stringify(join(missingDir, "memory", "worker.mjs"));
const missingSrc = `const { spawn } = require("node:child_process");
spawn(process.execPath, [${w}], { stdio: "ignore", env: { ...process.env, QUICK: "1" } });
const live = [];
setTimeout(() => { live.push(spawn(process.execPath, [${w}], { stdio: "ignore" }), spawn("sh", ["-c", 'exec "$N" "$W"'], { stdio: "ignore", env: { ...process.env, N: process.execPath, W: ${w} } })); }, 300);
process.on("SIGTERM", () => { for (const c of live) c.kill("SIGTERM"); setTimeout(() => process.exit(0), 400); });
setInterval(() => {}, 1000);`;
const mp = spawn(process.execPath, ["--import", pathToFileURL(join(here, "childexit-preload.mjs")).href, "-e", missingSrc], { stdio: "ignore", env: { ...process.env, CHILDEXIT_LOG: missingLog } });
await new Promise((r) => setTimeout(r, 1200));
const mm = await measureStop(mp);
const missing = { workers: mm.workers, logged: summarize(missingLog).helpers, unlogged: unlogged(missingLog, mm.workerPids) }; rmSync(missingDir, { recursive: true, force: true });
if (missing.workers !== 2 || missing.logged !== 2 || missing.unlogged !== 1) fail(0, `a worker seen at the stop with no exit row was covered by another worker's row (workers=${missing.workers}, logged=${missing.logged}, unlogged=${missing.unlogged})`);
console.log("STOP-CHECK PASS");
