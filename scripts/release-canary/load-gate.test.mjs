// Real-state load gate witnesses. Entry point = the kit CLI `node load-gate.mjs <run dir>` (what the 05l/06l/05wl rows run),
// fed a run dir laid out exactly as the samplers and the rows write it. The Nov 30 RC figures (MAIN FINDING 2026-12-01T13:25Z:
// server 107-116% CPU idle, 12-15 MB/min steady and 107-115 MB/min in the first minutes, loop stall 30 s, memory_records rowid
// scan 79/min) each turn the gate FAIL on their own; a quiet run passes; anything unproven fails closed.
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, expect, test } from "vitest";
import { buildBacklog, sandboxRealCopy } from "./load-fixture.mjs";
import { recoverAll } from "../../server/engine-exec.ts";
import { clearEdits, isCleared, JSONL_FORMAT, skeletonOf } from "../../server/engine-plan-core.ts";
import { configureRedo, writeJoin, writeRedo } from "../../server/engine-redo.ts";
import { DataRoots } from "../../server/data-roots.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), "load-gate-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const MB = 1048576;
const LAUNCH = "2026-11-30T14:07:00.000Z";
const at = (sec) => new Date(Date.parse(LAUNCH) + sec * 1000).toISOString();

// 10 min + a little, a sample every 5 s; cpu/write rates per phase (first 180 s, then steady)
function samples({ startCpuPct = 30, cpuPct = 0.5, startMBPerMin = 2, mbPerMin = 0.5, healthAt = 5, healthMs = 20, end = 610 } = {}) {
  const rows = [];
  let cpu = 0, wb = 0, last = 0;
  for (let t = 0; t <= end; t += 5) {
    const dt = t - last; last = t;
    const warm = t <= 180;
    cpu += (warm ? startCpuPct : cpuPct) / 100 * dt * 1000;
    wb += (warm ? startMBPerMin : mbPerMin) * MB * dt / 60;
    rows.push(`${t * 1000}\t${Math.round(cpu)}\t${Math.round(wb)}\t${t >= healthAt && t % 15 === 0 ? healthMs : -1}`);
  }
  return `# t_ms\tcpu_ms\twrite_bytes\thealth_ms\n${rows.join("\n")}\n`;
}
const QUIET_LOG = [
  `[${at(1)}] [out] murage server on http://127.0.0.1:18799`,
  `[${at(2)}] [out] [startup] writes before first health=7`,
  `[${at(60)}] [err] [io-budget] writing 0.4 MB/min (budget 1)`,
  `[${at(400)}] [out] presence warm state engine=claude`,
].join("\n") + "\n";

function runGate(name, { launch1 = {}, launch2 = {}, skip = [] } = {}) {
  const dir = join(scratch, name);
  for (const [leg, spec] of [["launch1", launch1], ["launch2", launch2]]) {
    if (skip.includes(leg)) continue;
    mkdirSync(join(dir, leg), { recursive: true });
    // launch 2 is a restart with nothing new to do: quiet from its first health unless a row says otherwise
    const quiet = leg === "launch2" ? samples({ startCpuPct: 3 }) : samples();
    if (!skip.includes(`${leg}/samples`)) writeFileSync(join(dir, leg, "samples.tsv"), spec.samples ?? quiet);
    if (!skip.includes(`${leg}/log`)) writeFileSync(join(dir, leg, "server.log"), spec.log ?? QUIET_LOG);
    writeFileSync(join(dir, leg, "launched-at.txt"), `${spec.launchedAt ?? LAUNCH}\n`);
  }
  const run = spawnSync(process.execPath, [join(HERE, "load-gate.mjs"), dir], { encoding: "utf8" });
  const verdict = run.stdout.trim().split("\n").pop();
  return { code: run.status, verdict, json: JSON.parse(readFileSync(join(dir, "verdict.json"), "utf8")) };
}

test("W0 control: a quiet idle run on both launches passes (first-run start burst allowed on launch 1 only)", () => {
  const r = runGate("quiet", { launch1: { samples: samples({ startMBPerMin: 40 }) } });
  expect(r.verdict).toBe("LOAD-GATE-PASS");
  expect(r.code).toBe(0);
  expect(r.json.launch1.metrics).toMatchObject({ firstHealthSec: 15, cpuAvgPct: 0.5, writeMBPerMin: 0.5, first3minWriteMB: 120, lagMaxMs: 20 });
});

// One Nov 30 symptom at a time, on launch 1, everything else quiet: each bar must catch its own symptom.
const rcRows = [
  ["W1 CPU 110% idle (Nov 30: 107-116%)", { samples: samples({ cpuPct: 110 }) }, /^launch1 CPU 110% > 5%/],
  ["W2 writes 13 MB/min steady (Nov 30: 12-15)", { samples: samples({ mbPerMin: 13 }) }, /^launch1 WRITES 13 MB\/min > 4/],
  ["W3 loop stall 30 s (Nov 30 morning)", { log: QUIET_LOG + `[${at(250)}] [out] [loop] stall blocked=30112ms holder=unknown\n` }, /^launch1 LOOP_LAG max 30112 ms > 1000/],
  ["W3b loop lag line max 4569 ms", { log: QUIET_LOG + `[${at(320)}] [out] [loop] lag p50=1 p99=51 max=4569 topSource=unknown\n` }, /^launch1 LOOP_LAG max 4569 ms > 1000/],
  ["W3c a 2.5 s health answer", { samples: samples({ healthMs: 2500 }) }, /^launch1 LOOP_LAG max 2500 ms > 1000/],
  ["W4 memory_records rowid scan 79/min", {
    log: QUIET_LOG + Array.from({ length: 79 }, (_, n) => `[${at(300 + n * 0.75)}] [out] [sqlite] slow op=SELECT rowid FROM memory_records WHERE rowid > ${1000 + n} ms=60 source=caller:scan@index.js:${n}`).join("\n") + "\n",
  }, /^launch1 JOB_REPEAT 79\/min > 6: \[sqlite\] slow op=\* rowid FROM memory_records WHERE rowid > # /],
];
test.each(rcRows)("%s turns the gate FAIL", (_name, launch1, reason) => {
  const r = runGate(_name.split(" ")[0], { launch1 });
  expect(r.code).toBe(1);
  expect(r.verdict.startsWith("LOAD-GATE-FAIL ")).toBe(true);
  expect(r.json.reasons).toHaveLength(1);
  expect(r.json.reasons[0]).toMatch(reason);
});

test("W5 the whole Nov 30 RC run fails on every bar it broke, on both launches", () => {
  const rc = {
    samples: samples({ startCpuPct: 110, cpuPct: 110, startMBPerMin: 110, mbPerMin: 13 }),
    log: QUIET_LOG + Array.from({ length: 60 }, (_, n) => `[${at(5 + n * 10)}] [out] deletion outcome result=completed engine=acp elapsedMs=${1507033692 + n}`).join("\n") + "\n"
      + `[${at(200)}] [out] [loop] stall blocked=30112ms holder=unknown\n`,
  };
  const r = runGate("W5", { launch1: rc, launch2: rc });
  expect(r.verdict.startsWith("LOAD-GATE-FAIL ")).toBe(true);
  const kinds = r.json.reasons.map((x) => x.split(" ").slice(0, 2).join(" "));
  expect(kinds).toEqual(["launch1 CPU", "launch1 WRITES", "launch1 LOOP_LAG", "launch2 CPU", "launch2 WRITES", "launch2 RESTART_REDO", "launch2 RESTART_REDO", "launch2 LOOP_LAG"]);
  // one backlog record every 10 s is 6/min: at the repeat bar, not over it; CPU and writes catch that drain
  expect(r.json.launch1.metrics.topJobPerMin).toBe(6);
});

test("W6 a restart that redoes finished work (a 60 MB start burst on launch 2) fails; the same burst on launch 1 passes", () => {
  const burst = samples({ startMBPerMin: 20, startCpuPct: 3 });
  expect(runGate("W6a", { launch1: { samples: burst } }).verdict).toBe("LOAD-GATE-PASS");
  const r = runGate("W6b", { launch2: { samples: burst } });
  expect(r.json.reasons).toEqual(["launch2 RESTART_REDO first 180s wrote 60 MB > 12"]);
});

test("W7 fails closed when anything is unproven", () => {
  expect(runGate("W7a", { skip: ["launch2"] }).json.reasons).toContain("launch2 NO_SECOND_LAUNCH");
  expect(runGate("W7b", { launch1: { samples: samples({ end: 400 }) } }).json.reasons).toEqual(["launch1 WINDOW_SHORT 400s < 600s"]);
  expect(runGate("W7c", { launch1: { samples: samples({ healthAt: 9999 }) } }).json.reasons).toEqual(["launch1 NO_HEALTH"]);
  expect(runGate("W7d", { skip: ["launch1/log"] }).json.reasons).toEqual(["launch1 WINDOW_SHORT 0s < 600s", "launch1 NO_HEALTH", "launch1 NO_STEADY_SAMPLES", "launch1 NO_LOG"]);
  expect(runGate("W7e", { skip: ["launch1/samples"] }).code).toBe(1);
  // the app rotated server.log at launch: the copy from the old offset is empty
  expect(runGate("W7f", { launch1: { log: "" } }).json.reasons).toEqual(["launch1 LOG_EMPTY"]);
  // a probe unanswered after the first health (written as 999999 ms) is lag, not a missing sample
  const stalled = samples().replace(/^(305000\t\d+\t\d+\t)-1$/m, "$1999999");
  expect(runGate("W7g", { launch1: { samples: stalled } }).json.reasons).toEqual(["launch1 LOOP_LAG max 999999 ms > 1000"]);
});

test("W8 bars are strict: 5% CPU, 4 MB/min, 1000 ms and 6 repeats a minute pass; one step over fails", () => {
  const six = QUIET_LOG + Array.from({ length: 6 }, (_, n) => `[${at(300 + n)}] [out] memory receipts revoked scope=records cause=import count=0`).join("\n") + "\n";
  const atBar = runGate("W8a", { launch1: { samples: samples({ cpuPct: 5, mbPerMin: 4, healthMs: 1000 }), log: six } });
  expect(atBar.verdict).toBe("LOAD-GATE-PASS");
  const seven = six + `[${at(310)}] [out] memory receipts revoked scope=records cause=import count=0\n`;
  expect(runGate("W8b", { launch1: { log: seven } }).json.reasons).toEqual(["launch1 JOB_REPEAT 7/min > 6: memory receipts revoked scope=* cause=* count=*"]);
});

test("W9 the sampler reads OS counters of a real process: its writes and its health answers land in samples.tsv", async () => {
  if (process.platform !== "linux") return;
  const dir = join(scratch, "W9");
  mkdirSync(dir, { recursive: true });
  const log = join(dir, "server.log");
  const marker = `load-gate-w9-${process.pid}`;
  // a stand-in server: logs its port like the app, answers /api/health, writes 8 MiB with fsync
  const child = spawn(process.execPath, ["-e", `
    const http = require("node:http"), fs = require("node:fs");
    const s = http.createServer((q, r) => r.end("{}")).listen(0, "127.0.0.1", () => {
      fs.appendFileSync(${JSON.stringify(log)}, "murage server on http://127.0.0.1:" + s.address().port + "\\n");
      const fd = fs.openSync(${JSON.stringify(join(dir, "blob"))}, "w");
      for (let i = 0; i < 8; i++) { fs.writeSync(fd, Buffer.alloc(1048576, 1)); fs.fsyncSync(fd); }
      fs.closeSync(fd);
      let x = 0; const end = Date.now() + 1500; while (Date.now() < end) x++;
    });`, marker], { stdio: "ignore" });
  try {
    const run = spawnSync("python3", ["-I", join(HERE, "load-sample.py"), "--match", marker, "--log", log, "--out", join(dir, "out"), "--seconds", "6"], { encoding: "utf8", timeout: 30_000, env: { ...process.env, LOAD_LOG_FROM: "0" } });
    expect(run.status).toBe(0);
    const rows = readFileSync(join(dir, "out", "samples.tsv"), "utf8").trim().split("\n").slice(1).map((l) => l.split("\t").map(Number));
    const last = rows[rows.length - 1];
    expect(last[0]).toBeGreaterThanOrEqual(6000);
    expect(last[2]).toBeGreaterThanOrEqual(8 * MB);
    expect(last[1]).toBeGreaterThanOrEqual(1000);
    expect(rows.some((r) => r[3] >= 0)).toBe(true);
  } finally { child.kill(); }
});

test("W10 the backlog fixture holds 53 records 17 days old naming engine homes with 3000 rollouts", () => {
  const dir = join(scratch, "W10");
  const now = Date.parse(LAUNCH);
  const out = buildBacklog(join(dir, "data"), join(dir, "homes"), { now });
  const list = JSON.parse(readFileSync(out.journal, "utf8"));
  expect(list).toHaveLength(53);
  expect(Math.floor((now - Math.max(...list.map((e) => e.createdAt))) / 86_400_000)).toBe(16);
  expect(Math.floor((now - Math.min(...list.map((e) => e.createdAt))) / 86_400_000)).toBe(17);
  expect(list.every((e) => e.engineHomes.length === 2 && Array.isArray(e.threadIds) && typeof e.id === "string")).toBe(true);
  // every record names a desk whose thread folder exists, so the start-up pass has real work (not an inert journal)
  expect(list.every((e) => e.desks.length === 1 && existsSync(join(dir, "data", "workspaces", e.desks[0].botId, "threads", e.desks[0].threadId, "a.md")))).toBe(true);
  expect(() => buildBacklog(join(dir, "data"), join(dir, "homes2"), { now })).toThrow("LOAD_FIXTURE_EXISTS");
});

test("W11 a repeated job is named without its paths or quoted text (a verdict never carries a user folder)", () => {
  const line = (n) => `[${at(300 + n)}] [err] [fuigo] Skipping PATH binary "/Users/sample-owner/.local/bin/tool" (path-older-than-bundled) C:\\Users\\Public\\x`;
  const r = runGate("W11", { launch1: { log: QUIET_LOG + Array.from({ length: 8 }, (_, n) => line(n)).join("\n") + "\n" } });
  expect(r.json.reasons).toEqual(["launch1 JOB_REPEAT 8/min > 6: [fuigo] Skipping PATH binary * (path-older-than-bundled) *"]);
});

test("W12 a sampler that matched no process (zero counters, health answering) fails, never passes as a quiet server", () => {
  const zero = samples({ startCpuPct: 0, cpuPct: 0, startMBPerMin: 0, mbPerMin: 0 });
  expect(runGate("W12", { launch1: { samples: zero } }).json.reasons).toEqual(["launch1 NO_PROCESS_MEASURED"]);
});

test("W13 the sampler exits non-zero when no process matches", () => {
  if (process.platform !== "linux") return;
  const dir = join(scratch, "W13");
  const run = spawnSync("python3", ["-I", join(HERE, "load-sample.py"), "--match", `no-such-process-${process.pid}-x`, "--log", join(dir, "none.log"), "--out", dir, "--seconds", "1"], { encoding: "utf8", timeout: 30_000, env: { ...process.env, LOAD_LOG_FROM: "0" } });
  expect(run.status).toBe(3);
  // without the log size taken before the launch the sampler cannot tell this launch's port from an earlier one: it refuses
  const bare = spawnSync("python3", ["-I", join(HERE, "load-sample.py"), "--match", "x", "--log", join(dir, "none.log"), "--out", join(dir, "bare"), "--seconds", "1"], { encoding: "utf8", timeout: 30_000, env: { ...process.env, LOAD_LOG_FROM: "" } });
  expect(bare.stderr).toContain("LOAD_LOG_FROM");
  expect(bare.status).toBe(2);
  expect(existsSync(join(dir, "bare", "samples.tsv"))).toBe(false);
});

test("W14 the real-data copy is sandboxed: engine homes its queues name are copied and every path to them rewritten", () => {
  const dir = join(scratch, "W14"), real = join(dir, "owner-home", ".codex"), copy = join(dir, "copy");
  mkdirSync(join(real, "sessions"), { recursive: true });
  writeFileSync(join(real, "sessions", "rollout.jsonl"), "{}\n");
  mkdirSync(join(copy, "engine-redo"), { recursive: true });
  writeFileSync(join(copy, "pending-deletions.json"), JSON.stringify([{ id: "r1", threadIds: ["t"], engineHomes: [{ engine: "codex", home: real }] }]));
  writeFileSync(join(copy, "engine-redo", "r1.json"), JSON.stringify({ home: real }));
  let out;
  expect(() => { out = sandboxRealCopy(copy, join(dir, "homes")); }).not.toThrow();
  expect(out).toEqual({ homes: 1, files: 2 });
  for (const f of ["pending-deletions.json", join("engine-redo", "r1.json")]) expect(readFileSync(join(copy, f), "utf8")).not.toContain(real);
  expect(JSON.parse(readFileSync(join(copy, "pending-deletions.json"), "utf8"))[0].engineHomes[0].home).toBe(join(dir, "homes", "0"));
  expect(existsSync(join(dir, "homes", "0", "sessions", "rollout.jsonl"))).toBe(true);
});

test("W15 the sampler writes an unanswered probe after the first health as 999999 ms (a stalled server is lag, not a gap)", async () => {
  if (process.platform !== "linux") return;
  const dir = join(scratch, "W15");
  mkdirSync(dir, { recursive: true });
  const log = join(dir, "server.log");
  const marker = `load-gate-w15-${process.pid}`;
  // answers the first health probe, then blocks its event loop (a stall) for the rest of the run
  const child = spawn(process.execPath, ["-e", `
    const http = require("node:http"), fs = require("node:fs");
    const s = http.createServer((q, r) => { r.end("{}"); setTimeout(() => { const end = Date.now() + 40000; while (Date.now() < end); }, 50); })
      .listen(0, "127.0.0.1", () => fs.appendFileSync(${JSON.stringify(log)}, "murage server on http://127.0.0.1:" + s.address().port + "\\n"));`, marker], { stdio: "ignore" });
  try {
    const run = spawnSync("python3", ["-I", join(HERE, "load-sample.py"), "--match", marker, "--log", log, "--out", join(dir, "out"), "--seconds", "28"], { encoding: "utf8", timeout: 60_000, env: { ...process.env, LOAD_LOG_FROM: "0" } });
    expect(run.status).toBe(0);
    const health = readFileSync(join(dir, "out", "samples.tsv"), "utf8").trim().split("\n").slice(1).map((l) => Number(l.split("\t")[3]));
    expect(health.filter((h) => h >= 0 && h < 999999).length).toBeGreaterThanOrEqual(1);
    expect(health).toContain(999999);
  } finally { child.kill(); }
}, 90_000);

test("W16 a start-up pass over many distinct items (8 index builds in the first minute) is not a repeated job", () => {
  const start = QUIET_LOG + Array.from({ length: 8 }, (_, n) => `[${at(2 + n * 0.1)}] [out] [memory] index build before listen name=index_${n} ms=1`).join("\n") + "\n";
  expect(runGate("W16", { launch1: { log: start } }).verdict).toBe("LOAD-GATE-PASS");
});

test("W17 a statement the app's minute report counts more than 6 times an idle minute fails (the field 'rowid scan x79/min')", () => {
  const report = (sec, n) => `[${at(sec)}] [err] [io-budget] writing 1.2 MB/min (budget 1); source: unnamed; bytes: os 1.2 MB; top statements: 40ms x${n} SELECT rowid AS rid,state FROM memory_records WHERE rowid>? ORDER BY rowid LIMIT ? | 3ms x2 SELECT 1`;
  expect(runGate("W17a", { launch1: { log: QUIET_LOG + report(300, 6) + "\n" } }).verdict).toBe("LOAD-GATE-PASS");
  const r = runGate("W17b", { launch1: { log: QUIET_LOG + report(300, 79) + "\n" } });
  expect(r.json.reasons).toEqual(["launch1 JOB_REPEAT 79/min > 6: [statement] SELECT rowid AS rid,state FROM memory_records WHERE rowid>? ORDER BY rowid LIMIT ?"]);
});

test("W6c a restart that redoes work as CPU (7.5% between first health and 3 min, the live Nov 30 launch 2) fails", () => {
  const r = runGate("W6c", { launch2: { samples: samples({ startCpuPct: 7.5 }) } });
  expect(r.json.reasons).toEqual(["launch2 RESTART_REDO cpu 7.5% from first health to 180s > 5%"]);
});

test("W14b a home named only by a redo record is copied and re-pointed too", () => {
  const dir = join(scratch, "W14b"), real = join(dir, "owner-home", ".claude"), copy = join(dir, "copy");
  mkdirSync(join(real, "projects"), { recursive: true });
  mkdirSync(join(copy, "engine-redo"), { recursive: true });
  writeFileSync(join(copy, "pending-deletions.json"), "[]");
  writeFileSync(join(copy, "engine-redo", `${"b".repeat(32)}.json`), JSON.stringify({ v: 2, kind: "rows", id: "b".repeat(32), engine: "claude", home: real, path: join(real, "projects", "p.jsonl"), dev: "1", ino: "2", how: "inplace", format: "jsonl", rows: [] }));
  let out;
  expect(() => { out = sandboxRealCopy(copy, join(dir, "homes")); }).not.toThrow();
  expect(readFileSync(join(copy, "engine-redo", `${"b".repeat(32)}.json`), "utf8")).not.toContain(real);
  expect(out).toEqual({ homes: 1, files: 2 });
});

test("W7h a launch time that does not parse fails closed (no window can be placed on the log)", () => {
  expect(runGate("W7h", { launch1: { launchedAt: "not a time" } }).json.reasons).toContain("launch1 NO_LAUNCH_TIME");
});

test("W18 on a restart the sampler probes the port the NEW launch logs, never launch 1's port left in the shared log", async () => {
  if (process.platform !== "linux") return;
  const dir = join(scratch, "W18");
  mkdirSync(dir, { recursive: true });
  const log = join(dir, "server.log"), oldHits = join(dir, "old-hits");
  const marker = `load-gate-w18-${process.pid}`;
  // launch 1's listener is still up on its port (a lingering process or an unrelated server that took it) and counts every probe
  const old = spawn(process.execPath, ["-e", `
    const http = require("node:http"), fs = require("node:fs"); let n = 0;
    const s = http.createServer((q, r) => { fs.writeFileSync(${JSON.stringify(oldHits)}, String(++n)); r.end("{}"); })
      .listen(0, "127.0.0.1", () => fs.appendFileSync(${JSON.stringify(log)}, "murage server on http://127.0.0.1:" + s.address().port + "\\n"));`], { stdio: "ignore" });
  for (let i = 0; i < 100 && !existsSync(log); i++) await new Promise((r) => setTimeout(r, 50));
  // launch 2 takes 3 s to listen, then logs its own (different) port to the same log
  const child = spawn(process.execPath, ["-e", `
    const http = require("node:http"), fs = require("node:fs");
    setTimeout(() => { const s = http.createServer((q, r) => r.end("{}"))
      .listen(0, "127.0.0.1", () => fs.appendFileSync(${JSON.stringify(log)}, "murage server on http://127.0.0.1:" + s.address().port + "\\n")); }, 3000);`, marker], { stdio: "ignore" });
  try {
    expect(readFileSync(log, "utf8")).toMatch(/127\.0\.0\.1:\d+/);
    const run = spawnSync("python3", ["-I", join(HERE, "load-sample.py"), "--match", marker, "--log", log, "--out", join(dir, "out"), "--seconds", "7"], { encoding: "utf8", timeout: 40_000, env: { ...process.env, LOAD_LOG_FROM: String(statSync(log).size) } });
    expect(run.status).toBe(0);
    const health = readFileSync(join(dir, "out", "samples.tsv"), "utf8").trim().split("\n").slice(1).map((l) => Number(l.split("\t")[3]));
    expect(existsSync(oldHits) ? Number(readFileSync(oldHits, "utf8")) : 0).toBe(0);
    expect(health.some((h) => h >= 0 && h < 999999)).toBe(true);
  } finally { child.kill(); old.kill(); }
}, 60_000);

test("W14c the sandbox copies and re-points every path key of an engine home: secondary (Qwen/Cursor) and db (OpenCode), via the kit CLI", () => {
  const dir = join(scratch, "W14c"), owner = join(dir, "owner-home"), copy = join(dir, "copy");
  const runtime = join(owner, "qwen-runtime"), secondary = join(owner, ".qwen"), cursorCfg = join(owner, "cfg", "cursor"), db = join(owner, "oc", "opencode.db");
  for (const d of [runtime, secondary, cursorCfg, dirname(db)]) mkdirSync(d, { recursive: true });
  writeFileSync(join(secondary, "settings.json"), "{}");
  writeFileSync(db, "sqlite-fixture");
  mkdirSync(copy, { recursive: true });
  writeFileSync(join(copy, "pending-deletions.json"), JSON.stringify([{ id: "r1", threadIds: ["t"], engineHomes: [
    { engine: "qwen", home: runtime, secondary }, { engine: "cursor", home: join(copy, "inside"), secondary: cursorCfg },
    { engine: "opencode", home: join(copy, "inside-oc"), db }] }]));
  const run = spawnSync(process.execPath, [join(HERE, "load-fixture.mjs"), "--sandbox", copy, join(dir, "homes")], { encoding: "utf8" });
  expect(run.status).toBe(0);
  const text = readFileSync(join(copy, "pending-deletions.json"), "utf8");
  for (const real of [runtime, secondary, cursorCfg, db]) expect(text).not.toContain(real);
  const homes = JSON.parse(text)[0].engineHomes;
  expect(readFileSync(homes[2].db, "utf8")).toBe("sqlite-fixture");
  expect(existsSync(join(homes[0].secondary, "settings.json"))).toBe(true);
});

test("W14d a relative engine path in the copy's queues refuses the launch (it would resolve against the server's cwd)", () => {
  const dir = join(scratch, "W14d"), copy = join(dir, "copy");
  mkdirSync(copy, { recursive: true });
  writeFileSync(join(copy, "pending-deletions.json"), JSON.stringify([{ id: "r1", engineHomes: [{ engine: "opencode", home: join(copy, "oc"), db: "opencode.db" }] }]));
  const run = spawnSync(process.execPath, [join(HERE, "load-fixture.mjs"), "--sandbox", copy, join(dir, "homes")], { encoding: "utf8" });
  expect(run.stderr).toContain("LOAD_SANDBOX_RELATIVE db");
  expect(run.status).not.toBe(0);
});

test("W14e only the paths the app acts on are sandboxed: an owed item's home is re-pointed, a transcript's db/home args are left alone (no throw, no copy)", () => {
  const dir = join(scratch, "W14e"), owner = join(dir, "owner-home"), copy = join(dir, "copy");
  const codex = join(owner, ".codex"), claude = join(owner, ".claude");
  mkdirSync(join(codex, "sessions"), { recursive: true });
  mkdirSync(claude, { recursive: true });
  writeFileSync(join(owner, "sign-in.json"), "{}");
  mkdirSync(copy, { recursive: true });
  // the journal of a deletion still owed (conversation-deletion.ts:154: owed.items[].home = "<engine>\0<home>"), naming a home engineHomes does not
  writeFileSync(join(copy, "pending-deletions.json"), JSON.stringify([{ id: "r1", threadIds: ["t"], engineHomes: [{ engine: "claude", home: claude }],
    owed: { since: 1, items: [{ engine: "codex", code: "held", home: `codex\0${codex}`, since: 1 }] } }]));
  // a transcript whose tool call carried "db" and "home" arguments: not an engine path
  writeFileSync(join(copy, "messages-t1.json"), JSON.stringify([{ role: "tool", args: { db: "main", home: owner } }]));
  const run = spawnSync(process.execPath, [join(HERE, "load-fixture.mjs"), "--sandbox", copy, join(dir, "homes")], { encoding: "utf8" });
  expect(run.status).toBe(0);
  const owedHome = JSON.parse(readFileSync(join(copy, "pending-deletions.json"), "utf8"))[0].owed.items[0].home;
  expect(owedHome.startsWith(`codex\0${join(dir, "homes")}`)).toBe(true);
  expect(existsSync(join(dir, "homes", "0", "sign-in.json")) || existsSync(join(dir, "homes", "1", "sign-in.json")) || existsSync(join(dir, "homes", "2", "sign-in.json"))).toBe(false);
});

test("W14f a path the rewrite could not re-point (escaped in the file) refuses the launch", () => {
  const dir = join(scratch, "W14f"), real = join(dir, "owner-home", ".codex"), copy = join(dir, "copy");
  mkdirSync(real, { recursive: true });
  mkdirSync(copy, { recursive: true });
  // valid JSON with an escaped letter (any OS: a Windows path has no slash to escape): parses to the real path, but the text holds no plain copy of it
  writeFileSync(join(copy, "pending-deletions.json"), `[{"id":"r1","threadIds":["t"],"engineHomes":[{"engine":"codex","home":${JSON.stringify(real).replace("owner-home", "\\u006fwner-home")}}]}]`);
  const run = spawnSync(process.execPath, [join(HERE, "load-fixture.mjs"), "--sandbox", copy, join(dir, "homes")], { encoding: "utf8" });
  expect(run.stderr).toContain("LOAD_SANDBOX_LEFT home");
  expect(run.status).not.toBe(0);
});

test("W14g a redo file path the rewrite could not re-point (escaped) refuses the launch, though its home moved: rows path, join into.path, join from.path", () => {
  // the record shapes the app writes (engine-redo.ts:42-70), home plain, one file path with an escaped letter inside its home prefix (\u006f, any OS: a Windows path has no slash to escape): home is re-pointed, that path would still name the real file
  const rows = [["rows path", (esc, plain) => `"kind":"rows","path":${esc},"dev":"1","ino":"2","how":"inplace","format":"jsonl","rows":[]`],
    ["join into", (esc, plain) => `"kind":"join","into":{"path":${esc},"dev":"1","ino":"2"},"from":{"path":${plain},"dev":"1","ino":"3"},"base":0,"lead":0`],
    ["join from", (esc, plain) => `"kind":"join","into":{"path":${plain},"dev":"1","ino":"2"},"from":{"path":${esc},"dev":"1","ino":"3"},"base":0,"lead":0`]];
  for (const [row, body] of rows) {
    const dir = join(scratch, "W14g", row.replace(" ", "-")), real = join(dir, "owner-home", ".claude"), copy = join(dir, "copy"), file = join(real, "projects", "p.jsonl");
    mkdirSync(join(real, "projects"), { recursive: true });
    mkdirSync(join(copy, "engine-redo"), { recursive: true });
    writeFileSync(join(copy, "pending-deletions.json"), "[]");
    writeFileSync(join(copy, "engine-redo", `${"c".repeat(32)}.json`), `{"v":2,"id":"${"c".repeat(32)}","engine":"claude","home":${JSON.stringify(real)},${body(JSON.stringify(file).replace("owner-home", "\\u006fwner-home"), JSON.stringify(file))}}`);
    const run = spawnSync(process.execPath, [join(HERE, "load-fixture.mjs"), "--sandbox", copy, join(dir, "homes")], { encoding: "utf8" });
    expect(run.stderr, row).toContain("LOAD_SANDBOX_LEFT redo path");
    expect(run.status, row).not.toBe(0);
  }
});

test("W14i a journal or redo record that does not parse refuses the launch (its homes cannot be seen, so cannot be sandboxed)", () => {
  for (const [row, name] of [["journal", "pending-deletions.json"], ["redo", join("engine-redo", `${"a".repeat(32)}.json`)]]) {
    const dir = join(scratch, "W14i", row), copy = join(dir, "copy");
    mkdirSync(join(copy, "engine-redo"), { recursive: true });
    writeFileSync(join(copy, "pending-deletions.json"), "[]");
    writeFileSync(join(copy, name), `[{"id":"x","engineHomes":[{"home":${JSON.stringify(join(dir, "owner-home"))}`);
    const run = spawnSync(process.execPath, [join(HERE, "load-fixture.mjs"), "--sandbox", copy, join(dir, "homes")], { encoding: "utf8" });
    expect(run.stderr, row).toContain("LOAD_SANDBOX_UNREADABLE");
    expect(run.status, row).not.toBe(0);
  }
});

test("W14h redo records carry the COPY's file identity after the sandbox, under every name recovery tries (rows path/aside, join into/from)", () => {
  const dir = join(scratch, "W14h"), real = join(dir, "owner-home", ".claude"), copy = join(dir, "copy"), p = join(real, "projects");
  mkdirSync(p, { recursive: true });
  mkdirSync(join(copy, "engine-redo"), { recursive: true });
  writeFileSync(join(copy, "pending-deletions.json"), "[]");
  for (const name of ["plain.jsonl", "set.jsonl.murage-deleting", "older.jsonl", "newer.jsonl.murage-rejoining", "replaced.jsonl"]) writeFileSync(join(p, name), `${name}\n`);
  const id = (path) => { const s = statSync(path, { bigint: true }); return { dev: String(s.dev), ino: String(s.ino) }; };
  const rec = (n, body) => writeFileSync(join(copy, "engine-redo", `${n.repeat(32)}.json`), JSON.stringify({ v: 2, id: n.repeat(32), engine: "claude", home: real, ...body }));
  const rows = (path, ident) => ({ kind: "rows", path, ...ident, how: "inplace", format: "jsonl", rows: [] });
  rec("d", rows(join(p, "plain.jsonl"), id(join(p, "plain.jsonl"))));
  // written under the plain name, the file was set aside since: recovery tries the aside (engine-exec.ts:1371)
  rec("e", rows(join(p, "set.jsonl"), id(join(p, "set.jsonl.murage-deleting"))));
  // join: into recorded under its aside name, now back under its base (engine-exec.ts:1194); from under its private name
  rec("f", { kind: "join", into: { path: join(p, "older.jsonl.murage-deleting"), ...id(join(p, "older.jsonl")) }, from: { path: join(p, "newer.jsonl.murage-rejoining"), ...id(join(p, "newer.jsonl.murage-rejoining")) }, base: 0, lead: 0 });
  // the engine replaced this file (another identity): no name matches on the real side, so none may match on the copy either
  rec("g", rows(join(p, "replaced.jsonl"), { dev: "1", ino: "2" }));
  const run = spawnSync(process.execPath, [join(HERE, "load-fixture.mjs"), "--sandbox", copy, join(dir, "homes")], { encoding: "utf8" });
  expect(run.status).toBe(0);
  const read = (n) => JSON.parse(readFileSync(join(copy, "engine-redo", `${n.repeat(32)}.json`), "utf8"));
  // the app's check (engine-exec.ts:1193, :1372): String(lstat dev/ino) of the name equals the record's dev/ino
  const same = (path, ident) => { try { const s = statSync(path, { bigint: true }); return String(s.dev) === ident.dev && String(s.ino) === ident.ino; } catch { return false; } };
  const d = read("d"), e = read("e"), f = read("f"), g = read("g");
  expect(same(d.path, d)).toBe(true);
  expect(same(`${e.path}.murage-deleting`, e)).toBe(true);
  expect(same(f.into.path.slice(0, -".murage-deleting".length), f.into)).toBe(true);
  expect(same(f.from.path, f.from)).toBe(true);
  expect(g.path.startsWith(join(dir, "homes")) && g.dev === "1" && g.ino === "2").toBe(true);
});

test("W14h recovery: the app's own recovery run on the sandboxed copy finishes a pending join there, so a dropped join fails the gate (Astra 717b8babe8)", () => {
  // The owner's data folder holds a JOIN journal written by the app's own writer (engine-redo.ts writeJoin): the newer file under its private
  // name, the older one recorded under its aside name and back under its base since (engine-exec.ts:1194). The kit copies the data folder
  // (new inodes) and runs the sandbox CLI (05l-loadgate.sh); the launched server's start-up recovery (engine-exec.ts recoverAll) then runs on
  // the copy. If the copy's journal keeps the REAL identities, finishJoin matches neither file and drops the journal (:1209): the rows of the
  // newer file stay stranded under the private name and the gate measures a restart with no redo work.
  const dir = join(scratch, "W14h-recover"), data = join(dir, "data"), copy = join(dir, "copy"), real = join(dir, "owner-home", ".claude"), p = join(real, "projects");
  mkdirSync(p, { recursive: true });
  const older = join(p, "older.jsonl"), newer = join(p, "newer.jsonl.murage-rejoining");
  writeFileSync(older, '{"row":"older"}\n');
  writeFileSync(newer, '{"row":"newer"}\n');
  const id = (path) => { const s = statSync(path, { bigint: true }); return { dev: String(s.dev), ino: String(s.ino) }; };
  configureRedo(join(data, "engine-redo"));
  try {
    mkdirSync(join(data, "engine-redo"), { recursive: true });
    writeFileSync(join(data, "pending-deletions.json"), "[]");
    // a real data folder names itself as its root (data-roots.ts); the copy carries that record too
    writeFileSync(join(data, ".murage-root.json"), JSON.stringify({ schema: 1, root: data, previous: [] }));
    writeJoin({ into: { path: `${older}.murage-deleting`, ...id(older) }, from: { path: newer, ...id(newer) }, base: statSync(older).size, lead: 0, engine: "claude", home: real });
    const realBefore = { older: readFileSync(older, "utf8"), newer: existsSync(newer) && readFileSync(newer, "utf8"), journals: readdirSync(join(data, "engine-redo")) };
    cpSync(data, copy, { recursive: true });
    const run = spawnSync(process.execPath, [join(HERE, "load-fixture.mjs"), "--sandbox", copy, join(dir, "homes")], { encoding: "utf8" });
    expect(run.status, run.stderr).toBe(0);
    // the sandbox leaves the join pending: it never finishes or drops the journal itself
    expect(readdirSync(join(copy, "engine-redo"))).toHaveLength(1);
    // the server's start order on the copy: the root record first (data-roots.ts:463), then recovery (engine-history-run.ts:56)
    new DataRoots(copy, () => {}).boot();
    configureRedo(join(copy, "engine-redo"));
    const result = recoverAll();
    // never on the owner's home: files and journal byte-identical
    expect({ older: readFileSync(older, "utf8"), newer: existsSync(newer) && readFileSync(newer, "utf8"), journals: readdirSync(join(data, "engine-redo")) }).toEqual(realBefore);
    if (process.platform === "win32") {
      // The app never sets a file aside on Windows (engine-exec.ts clearExclusively), so it never writes a join there: one brought from
      // another computer stays pending with both files and the journal as they are. The next case is the journal Windows does write.
      expect(result).toMatchObject({ pending: [{ engine: "claude", home: join(dir, "homes", "0") }], repaired: 0 });
      const kept = join(dir, "homes", "0", "projects");
      expect([readFileSync(join(kept, "older.jsonl"), "utf8"), readFileSync(join(kept, "newer.jsonl.murage-rejoining"), "utf8")]).toEqual([realBefore.older, realBefore.newer]);
      expect(readdirSync(join(copy, "engine-redo"))).toHaveLength(1);
      return;
    }
    expect(result).toEqual({ pending: [], repaired: 1 });
    // the join finished ON THE COPY: the newer rows joined into the older file, the private file and the journal gone
    const moved = join(dir, "homes", "0", "projects");
    const text = (path) => (existsSync(path) ? readFileSync(path, "utf8") : null);
    expect(text(join(moved, "older.jsonl"))).toBe('{"row":"older"}\n{"row":"newer"}\n');
    expect(existsSync(join(moved, "newer.jsonl.murage-rejoining"))).toBe(false);
    expect(readdirSync(join(copy, "engine-redo"))).toEqual([]);
  } finally { configureRedo(undefined); }
});

test("W14h recovery of a half-cleared row: the app's own recovery finishes it on the sandboxed copy, on every system, and never on the owner's home", () => {
  // A clear of the owner's Claude history was cut in the middle of a value: the journal (engine-redo.ts writeRedo, as engine-exec.ts writes it
  // before the first overwrite) names the row and what to write again.
  const dir = join(scratch, "W14h-rows"), data = join(dir, "data"), copy = join(dir, "copy"), real = join(dir, "owner-home", ".claude");
  mkdirSync(real, { recursive: true });
  const history = join(real, "history.jsonl"), format = JSONL_FORMAT["claude-history"];
  const other = Buffer.from('{"display":"another chat","pastedContents":{},"timestamp":1,"project":"/w","sessionId":"other"}');
  const row = Buffer.from('{"display":"words to clear","pastedContents":{"1":"pasted words"},"timestamp":2,"project":"/w","sessionId":"gone"}');
  const edits = clearEdits(row, format), skel = skeletonOf(row, edits), torn = Buffer.from(row);
  edits[0].bytes.copy(torn, edits[0].at, 0, 6);
  writeFileSync(history, Buffer.concat([other, Buffer.from("\n"), torn, Buffer.from("\n")]));
  configureRedo(join(data, "engine-redo"));
  try {
    mkdirSync(join(data, "engine-redo"), { recursive: true });
    writeFileSync(join(data, "pending-deletions.json"), "[]");
    writeFileSync(join(data, ".murage-root.json"), JSON.stringify({ schema: 1, root: data, previous: [] }));
    const at = statSync(history, { bigint: true });
    writeRedo({ path: history, dev: String(at.dev), ino: String(at.ino), engine: "claude", home: real, how: "dirlock", format: "claude-history",
      rows: [{ off: other.length + 1, len: row.length, skel, edits: edits.map((edit) => ({ at: edit.at, len: edit.len, kind: edit.kind })) }] });
    const before = { history: readFileSync(history, "utf8"), journals: readdirSync(join(data, "engine-redo")) };
    cpSync(data, copy, { recursive: true });
    const run = spawnSync(process.execPath, [join(HERE, "load-fixture.mjs"), "--sandbox", copy, join(dir, "homes")], { encoding: "utf8" });
    expect(run.status, run.stderr).toBe(0);
    expect(readdirSync(join(copy, "engine-redo"))).toHaveLength(1);
    new DataRoots(copy, () => {}).boot();
    configureRedo(join(copy, "engine-redo"));
    const result = recoverAll();
    expect({ history: readFileSync(history, "utf8"), journals: readdirSync(join(data, "engine-redo")) }).toEqual(before);
    expect(result).toEqual({ pending: [], repaired: 1 });
    const lines = readFileSync(join(dir, "homes", "0", "history.jsonl"), "utf8").split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe(other.toString());
    expect(lines[1]).not.toMatch(/words/);
    expect(isCleared(Buffer.from(lines[1]), format)).toBe(true);
    expect(JSON.parse(lines[1])).toMatchObject({ timestamp: 2, project: "/w", sessionId: "gone" });
    expect(readdirSync(join(copy, "engine-redo"))).toEqual([]);
  } finally { configureRedo(undefined); }
});

test("W14k a copied config.json with a byte order mark (Notepad) and no engine environment is read as the app reads it, not refused", () => {
  const dir = join(scratch, "W14k"), copy = join(dir, "copy");
  mkdirSync(join(copy, "engine-redo"), { recursive: true });
  writeFileSync(join(copy, "pending-deletions.json"), "[]");
  writeFileSync(join(copy, "config.json"), `\uFEFF${JSON.stringify({ instances: { codex: { driver: "codexAgent" } } })}`);
  const run = spawnSync(process.execPath, [join(HERE, "load-fixture.mjs"), "--sandbox", copy, join(dir, "homes")], { encoding: "utf8" });
  expect(run.stderr).not.toContain("LOAD_SANDBOX_UNREADABLE");
  expect(run.status).toBe(0);
});

test("W14j a copied config whose instance environment or configDir names an engine home refuses the launch (the app would resolve real homes from it)", () => {
  const rows = [["CODEX_HOME", { codex: { driver: "codexAgent", environment: { CODEX_HOME: "/owner/.codex" } } }],
    ["HERMES_HOME", { hermes: { driver: "hermesAgent", environment: { HERMES_HOME: "/owner/.hermes" } } }],
    ["FACTORY_HOME_OVERRIDE", { droid: { driver: "droidAgent", environment: { FACTORY_HOME_OVERRIDE: "/owner" } } }],
    ["HOME", { claude: { driver: "claudeAgent", environment: { HOME: "/owner" } } }],
    ["configDir", { claude: { driver: "claudeAgent", config: { configDir: "/owner/.claude" } } }]];
  for (const [key, instances] of rows) {
    const dir = join(scratch, "W14j", key), copy = join(dir, "copy");
    mkdirSync(join(copy, "engine-redo"), { recursive: true });
    writeFileSync(join(copy, "pending-deletions.json"), "[]");
    writeFileSync(join(copy, "config.json"), JSON.stringify({ instances }));
    const run = spawnSync(process.execPath, [join(HERE, "load-fixture.mjs"), "--sandbox", copy, join(dir, "homes")], { encoding: "utf8" });
    expect(run.stderr, key).toContain(`LOAD_SANDBOX_INSTANCE_ENV ${key}`);
    expect(run.status, key).not.toBe(0);
  }
});
