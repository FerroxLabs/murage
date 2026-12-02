// Real-state load gate (release canary, blocking). One launch of the packaged app on a copy of a
// real data dir (queues and backlog included), measured idle for 10 minutes by an OS sampler
// (load-sample.py / load-sample.ps1), judged here. Second launch on the same dir: same bars, plus
// a restart may not redo finished work (its first 3 minutes stay under the steady write bar).
// Fail closed: no samples, no health, a short window or an unreadable log is a FAIL, never a PASS.
import { existsSync, readFileSync } from "node:fs";

export const BARS = Object.freeze({
  warmupSec: 180, windowSec: 600, cpuPct: 5, writeMBPerMin: 4, lagMs: 1000, jobsPerMin: 6,
});
const MB = 1048576; // the app's own io-budget lines count MB as 2^20 (server/io-budget.ts)
const TS = /^\[(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z)\]\s*/;

// samples.tsv rows: t_ms (since launch), cpu_ms (server process, cumulative), write_bytes
// (server process, cumulative, OS counter), health_ms (latency of GET /api/health, -1 = no answer before the first
// one; after it the sampler writes UNANSWERED_MS for a probe that got no answer, so a stall or a dead server reads as lag)
export function parseSamples(text) {
  const rows = [];
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim() || line.startsWith("#")) continue;
    const cols = line.split("\t").map(Number);
    if (cols.length !== 4 || cols.some((n) => !Number.isFinite(n))) throw new Error(`LOAD_SAMPLE_ROW ${line.slice(0, 60)}`);
    rows.push({ t: cols[0], cpu: cols[1], wb: cols[2], health: cols[3] });
  }
  return rows;
}

// A log line names a job by its words: timestamps, numbers, ids and key values are dropped, so the
// same job on another thread or record counts as a repeat. Paths and quoted text are dropped too: a
// verdict line never carries a user name or folder.
export function jobSignature(line) {
  return line.replace(TS, "").replace(/^\[(?:out|err)\]\s*/, "")
    .replace(/"[^"]*"|'[^']*'/g, "*").replace(/(?:[A-Za-z]:)?[\\/][^\s]*/g, "*")
    .replace(/=("[^"]*"|\S+)/g, "=*").replace(/[0-9a-f]{8,}|[A-Za-z0-9_+/-]{24,}/gi, "*")
    .replace(/\d+(?:\.\d+)?/g, "#").replace(/\s+/g, " ").trim().slice(0, 120);
}

function at(rows, tMs) {
  // last sample at or before tMs
  let hit;
  for (const row of rows) if (row.t <= tMs) hit = row;
  return hit;
}

export function judgeLaunch({ samples, log, launchedAt, bars = BARS, second = false }) {
  const reasons = [];
  const rows = Array.isArray(samples) ? samples : [];
  const winMs = bars.windowSec * 1000, warmMs = bars.warmupSec * 1000;
  const end = rows.length ? rows[rows.length - 1] : undefined;
  const m = { firstHealthSec: null, cpuAvgPct: null, writeMBPerMin: null, first3minWriteMB: null, lagMaxMs: null, topJob: null, topJobPerMin: 0 };
  if (!end || end.t < winMs) {
    reasons.push(`WINDOW_SHORT ${end ? Math.round(end.t / 1000) : 0}s < ${bars.windowSec}s`);
  }
  // a server that ran 10 min used some CPU: zero means the sampler measured no process (wrong match), never a quiet server
  if (end && end.cpu - rows[0].cpu <= 0) reasons.push("NO_PROCESS_MEASURED");
  const healthy = rows.find((r) => r.health >= 0);
  if (healthy) m.firstHealthSec = +(healthy.t / 1000).toFixed(1);
  else reasons.push("NO_HEALTH");
  const w = at(rows, warmMs), first = rows[0];
  if (end && w && end.t > w.t) {
    m.cpuAvgPct = +((end.cpu - w.cpu) / (end.t - w.t) * 100).toFixed(1);
    m.writeMBPerMin = +((end.wb - w.wb) / MB / ((end.t - w.t) / 60000)).toFixed(2);
    m.first3minWriteMB = +((w.wb - first.wb) / MB).toFixed(1);
    if (m.cpuAvgPct > bars.cpuPct) reasons.push(`CPU ${m.cpuAvgPct}% > ${bars.cpuPct}% after ${bars.warmupSec}s`);
    if (m.writeMBPerMin > bars.writeMBPerMin) reasons.push(`WRITES ${m.writeMBPerMin} MB/min > ${bars.writeMBPerMin} after ${bars.warmupSec}s`);
    // a restart redoing finished work shows as a start burst: the steady bar holds from the start
    const startBar = bars.writeMBPerMin * bars.warmupSec / 60;
    if (second && m.first3minWriteMB > startBar) reasons.push(`RESTART_REDO first ${bars.warmupSec}s wrote ${m.first3minWriteMB} MB > ${startBar}`);
    // ...and as CPU: once it answers health, a restart with nothing new to do is as quiet as an idle app
    if (second && healthy && w.t > healthy.t) {
      const startCpu = +((w.cpu - healthy.cpu) / (w.t - healthy.t) * 100).toFixed(1);
      if (startCpu > bars.cpuPct) reasons.push(`RESTART_REDO cpu ${startCpu}% from first health to ${bars.warmupSec}s > ${bars.cpuPct}%`);
    }
  } else reasons.push("NO_STEADY_SAMPLES");

  // event-loop lag: the slowest health answer, and the app's own [loop] lines
  let lag = 0;
  for (const r of rows) if (r.health > lag) lag = r.health;
  if (typeof log !== "string") reasons.push("NO_LOG");
  const perMinute = new Map();
  let lines = 0;
  const t0 = Date.parse(launchedAt);
  if (typeof log === "string" && !Number.isFinite(t0)) reasons.push("NO_LAUNCH_TIME");
  for (const line of typeof log === "string" && Number.isFinite(t0) ? log.split(/\r?\n/) : []) {
    const ts = TS.exec(line);
    if (!ts) continue;
    const dt = Date.parse(ts[1]) - t0;
    if (dt < 0 || dt > winMs) continue;
    const lagLine = /\[loop\] (?:lag .*?max=(\d+)|stall blocked=(\d+)ms)/.exec(line);
    if (lagLine) lag = Math.max(lag, Number(lagLine[1] ?? lagLine[2]));
    lines++;
    // repeats are judged in the idle part (after the warmup): a start-up pass over N distinct items is not a loop
    if (dt < warmMs) continue;
    const key = `${Math.floor(dt / 60000)}\u0000${jobSignature(line)}`;
    perMinute.set(key, (perMinute.get(key) ?? 0) + 1);
    // the app's own minute report names its hottest statements with their count that minute ("top statements: 40ms x79
    // SELECT ..."): a statement run more than the bar each idle minute is a repeating job (the field "rowid scan x79/min")
    const top = line.indexOf("top statements:");
    if (top >= 0) for (const hit of line.slice(top).matchAll(/\d+ms x(\d+) ([^|]+)/g)) {
      const stmt = `${Math.floor(dt / 60000)}\u0000[statement] ${jobSignature(hit[2])}`;
      perMinute.set(stmt, Math.max(perMinute.get(stmt) ?? 0, Number(hit[1])));
    }
  }
  // the server logs its port at start: a window copy with no timestamped line is a lost log (rotation, wrong path), never a quiet one
  if (typeof log === "string" && Number.isFinite(t0) && lines === 0) reasons.push("LOG_EMPTY");
  m.lagMaxMs = lag;
  if (lag > bars.lagMs) reasons.push(`LOOP_LAG max ${lag} ms > ${bars.lagMs}`);
  for (const [key, n] of perMinute) {
    if (n > m.topJobPerMin) { m.topJobPerMin = n; m.topJob = key.split("\u0000")[1]; }
  }
  if (m.topJobPerMin > bars.jobsPerMin) reasons.push(`JOB_REPEAT ${m.topJobPerMin}/min > ${bars.jobsPerMin}: ${m.topJob}`);
  return { verdict: reasons.length ? "FAIL" : "PASS", reasons, metrics: m };
}

// Both launches must pass; the second one is the restart on the same data dir.
export function judgeGate({ first, second, bars = BARS }) {
  const a = judgeLaunch({ ...first, bars });
  const b = second ? judgeLaunch({ ...second, bars, second: true }) : { verdict: "FAIL", reasons: ["NO_SECOND_LAUNCH"], metrics: {} };
  const reasons = [...a.reasons.map((r) => `launch1 ${r}`), ...b.reasons.map((r) => `launch2 ${r}`)];
  return { verdict: reasons.length ? "FAIL" : "PASS", reasons, launch1: a, launch2: b };
}

// CLI: node load-gate.mjs <run dir with launch1/ and launch2/ (samples.tsv, server.log, launched-at.txt)>
// Prints one line LOAD-GATE-PASS|LOAD-GATE-FAIL <reasons> and writes verdict.json; exit 0 only on PASS.
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split(/[\\/]/).pop())) {
  const dir = process.argv[2];
  const read = (leg) => {
    if (!existsSync(`${dir}/${leg}`)) return undefined;
    try {
      return {
        samples: parseSamples(readFileSync(`${dir}/${leg}/samples.tsv`, "utf8")),
        log: readFileSync(`${dir}/${leg}/server.log`, "utf8"),
        launchedAt: readFileSync(`${dir}/${leg}/launched-at.txt`, "utf8").trim(),
      };
    } catch (error) { return { samples: [], log: undefined, launchedAt: "", error: String(error.message).slice(0, 120) }; }
  };
  const result = judgeGate({ first: read("launch1") ?? { samples: [] }, second: read("launch2") });
  const { writeFileSync } = await import("node:fs");
  writeFileSync(`${dir}/verdict.json`, JSON.stringify(result, null, 2));
  for (const leg of ["launch1", "launch2"]) console.log(`${leg} ${JSON.stringify(result[leg].metrics)}`);
  console.log(result.verdict === "PASS" ? "LOAD-GATE-PASS" : `LOAD-GATE-FAIL ${result.reasons.join("; ")}`);
  process.exit(result.verdict === "PASS" ? 0 : 1);
}
