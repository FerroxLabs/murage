// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.5: no command text may hold the command reader. The stop line runs on
// the server's own thread (server/index.ts stopLineFor), so a reader that
// never returns freezes every bot. 1.0.4's stop line did, on any delete of
// two targets in different top-level folders (`rd /s /q C:\Windows` read as
// POSIX names `/s` and `/q`; `rm -rf /tmp/a /var/b`; `Remove-Item C:\a, D:\b`):
// the climb to their common folder stopped only at a folder that holds both,
// and `/` was never one (server/stop-line.ts deleteHit).
//
// Every reader entry point is fed ~5k generated strings (cmd, PowerShell,
// POSIX, backslashes, rd, nested quotes, long inputs) plus the asked-before
// corpus, in a worker the test can stop: a call that does not come back
// within the watchdog fails the test with its input. The quiet-host gate
// checks 50 ms per call (best of three). One documented exception: the PowerShell
// always-ask entry is bound at 100 ms in 1.0.26 (MAIN-RULING 2026-12-18
// 04:42Z M310 BOUND: its answers stay exact; measured worst 81 ms, 1.0.25
// took 167-173 ms on the same lines). Every other entry keeps 50 ms.
// Fixture strings are inert data, never executed.
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { afterAll, describe, expect, it } from "vitest";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { generated } from "./testing/reader-hang-corpus.ts";

const home = mkdtempSync(join(tmpdir(), "murage-reader-hang-"));
afterAll(() => removeTempDirSync(home));

/** Per call. A call slower than this on all three tries fails. */
const CALL_MS = 50;
/** The one entry with its own bound (M310 BOUND ruling); no other entry may be listed. */
const ENTRY_CALL_MS: Record<string, number> = { "always ask, PowerShell": 100 };
/** No progress for this long is a reader that does not return. */
const WATCHDOG_MS = 5_000;

/** Each entry point the server judges a command through. */
const WORKER = (urls: Record<string, string>) => `
import { parentPort, workerData } from "node:worker_threads";
import { readFileSync } from "node:fs";
import { setImmediate, setTimeout } from "node:timers/promises";
import { posix, win32 } from "node:path";
const { classifyStopLine } = await import(${JSON.stringify(urls.stopLine)});
const { alwaysAskCommand, alwaysAskRoutineCommand } = await import(${JSON.stringify(urls.alwaysAsk)});
const { autoVerdict, approvalKey } = await import(${JSON.stringify(urls.autoApprove)});
const progress = new Int32Array(workerData.progress);
const CWD = "/work/project", WIN_CWD = "C:\\\\Users\\\\owner\\\\Projects\\\\site";
const nix = { cwd: CWD, roots: [CWD, "/tmp"], home: "/home/tester", knownRecipients: new Set(), realpath: (p) => posix.normalize(p) };
const win = { cwd: WIN_CWD, roots: [WIN_CWD], home: "C:\\\\Users\\\\owner", knownRecipients: new Set(), realpath: (p) => (/^[A-Za-z]:\\\\|^\\\\\\\\/.test(p) ? win32.normalize(p) : posix.normalize(p)) };
const AUTO = { autoApprove: true }, NO_LIMITS = { autoApprove: true, fullAccess: true, noLimits: true };
const calls = [
  ["stop line, POSIX place", (t) => classifyStopLine("Bash", { command: t }, "", nix)],
  ["stop line, Windows place", (t) => classifyStopLine("PowerShell", { command: t }, "", win)],
  ["stop line, card text only", (t) => classifyStopLine("Bash", {}, t, nix)],
  ["always ask, POSIX", (t) => alwaysAskCommand(t, CWD)],
  ["always ask, PowerShell", (t) => alwaysAskCommand(t, WIN_CWD, "command", "pwsh")],
  ["always ask, routine", (t) => alwaysAskRoutineCommand(t, CWD)],
  ["auto verdict, Auto", (t) => autoVerdict(AUTO, "Bash", t, { commandText: t, commandCwd: CWD })],
  ["auto verdict, No limits", (t) => autoVerdict(NO_LIMITS, "Bash", t, { commandText: t, commandCwd: CWD })],
  ["approval key", (t) => approvalKey("Bash", t)],
];
const limit = (entry) => workerData.entryCallMs[calls[entry][0]] ?? workerData.callMs;
function measure(i, c) {
  const text = workerData.inputs[i];
  Atomics.store(progress, 0, i);
  Atomics.store(progress, 1, c);
  Atomics.add(progress, 2, 1);
  const start = performance.now();
  try { calls[c][1](text); } catch (error) { parentPort.postMessage({ type: "threw", entry: calls[c][0], text: text.slice(0, 300), error: String(error).slice(0, 300) }); }
  return performance.now() - start;
}
let slow = [];
for (let i = 0; i < workerData.inputs.length; i++) {
  for (let c = 0; c < calls.length; c++) {
    const ms = measure(i, c);
    if (ms > limit(c)) slow.push({ i, c, ms });
  }
}
function quotaPauses() {
  try { return readFileSync("/sys/fs/cgroup/cpu.stat", "utf8").match(/^nr_throttled (\\d+)$/m)?.[1]; }
  catch { return undefined; }
}
async function beforeRetry() {
  let previous = quotaPauses();
  if (previous === undefined) { await setImmediate(); return; }
  // Start the timed retry after a quiet quota interval. The wait itself is not a reader call.
  for (let interval = 0; interval < 10; interval++) {
    await setTimeout(200);
    const current = quotaPauses();
    if (current === undefined || current === previous) return;
    previous = current;
  }
}
// Finish the corpus before sampling the outliers again so the first burst of contention only takes one sample.
for (let retry = 0; workerData.timed && retry < 2 && slow.length; retry++) {
  const remaining = [];
  for (const { i, c, ms } of slow) {
    await beforeRetry();
    const best = Math.min(ms, measure(i, c));
    if (best > limit(c)) remaining.push({ i, c, ms: best });
  }
  slow = remaining;
}
parentPort.postMessage({ type: "done", slow: slow.map(({ i, c, ms }) => ({
  entry: calls[c][0], ms: Math.round(ms), text: workerData.inputs[i].slice(0, 300),
})), entries: calls.map((c) => c[0]) });
`;

interface Outcome { hung?: { entry: number; text: string }; slow: Array<{ entry: string; ms: number; text: string }>; threw: unknown[]; entries: string[] }

function runReaders(inputs: string[], timed = true): Promise<Outcome> {
  const url = (path: string) => new URL(path, import.meta.url).href;
  const source = WORKER({ stopLine: url("./stop-line.ts"), alwaysAsk: url("./always-ask.ts"), autoApprove: url("./auto-approve.ts") });
  const progress = new SharedArrayBuffer(12);
  const view = new Int32Array(progress);
  const worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(source)}`), {
    workerData: { inputs, progress, timed, callMs: CALL_MS, entryCallMs: ENTRY_CALL_MS },
    execArgv: ["--experimental-strip-types"],
    env: { PATH: process.env.PATH ?? "", HOME: home, USERPROFILE: home, MURAGE_DATA_DIR: join(home, "data") },
  });
  const threw: unknown[] = [];
  return new Promise((resolve, reject) => {
    let seen = -1;
    let still = 0;
    const timer = setInterval(() => {
      const ticks = Atomics.load(view, 2);
      // the worker is still loading the readers
      if (ticks === 0) return;
      if (ticks !== seen) { seen = ticks; still = 0; return; }
      still += 250;
      if (still < WATCHDOG_MS) return;
      clearInterval(timer);
      const at = Atomics.load(view, 0);
      void worker.terminate().then(() => resolve({ hung: { entry: Atomics.load(view, 1), text: inputs[at]!.slice(0, 300) }, slow: [], threw, entries: [] }));
    }, 250);
    worker.on("message", (message: { type: string } & Omit<Outcome, "hung" | "threw">) => {
      if (message.type === "threw") { threw.push(message); return; }
      clearInterval(timer);
      void worker.terminate();
      resolve({ slow: message.slow, threw, entries: message.entries });
    });
    worker.once("error", (error) => { clearInterval(timer); reject(error); });
  });
}

describe("the 1.0.4 stop-line hang", () => {
  it("every delete of targets in separate top folders comes back, as a stop", async () => {
    const inputs = [
      "cmd.exe /c dir & rd /s /q C:\\Windows",
      "rd /s /q C:\\Windows",
      "rm -rf /tmp/a /var/b",
      "rm -r /a /b",
      "Remove-Item C:\\a\\x, D:\\b\\y",
    ];
    const outcome = await runReaders(inputs);
    expect(outcome.hung, JSON.stringify(outcome.hung)).toBeUndefined();
    expect(outcome.threw).toEqual([]);
    expect(outcome.slow).toEqual([]);
  }, 60_000);

  it("those deletes are stops", async () => {
    const { classifyStopLine } = await import("./stop-line.ts");
    const { posix, win32 } = await import("node:path");
    const nix = { cwd: "/work/project", roots: ["/work/project", "/tmp"], home: "/home/tester", knownRecipients: new Set<string>(), realpath: (p: string) => posix.normalize(p) };
    const win = { cwd: "C:\\Users\\owner\\site", roots: ["C:\\Users\\owner\\site"], home: "C:\\Users\\owner", knownRecipients: new Set<string>(), realpath: (p: string) => win32.normalize(p) };
    for (const command of ["rm -rf /tmp/a /var/b", "rm -r /a /b"]) expect(classifyStopLine("Bash", { command }, "", nix), command).toMatchObject({ kind: "delete" });
    expect(classifyStopLine("PowerShell", { command: "rd /s /q C:\\Windows" }, "", win)).toMatchObject({ kind: "delete" });
  });
});

describe("no command text holds a reader", () => {
  const before = JSON.parse(readFileSync(new URL("./testing/reader-gaps-104-asked-before.json", import.meta.url), "utf8")) as Record<string, string[]>;
  const corpus = [...new Set([...generated(5_000), ...Object.values(before).flat()])];
  it("the corpus is ~5k generated strings plus every asked-before command", () => {
    expect(corpus.length).toBeGreaterThan(7_000);
    expect(corpus.some((text) => text.length > 20_000)).toBe(true);
  });
  async function checkCorpus(timed: boolean) {
    const outcome = await runReaders(corpus, timed);
    expect(outcome.hung, JSON.stringify(outcome.hung)).toBeUndefined();
    expect(outcome.entries.length).toBe(9);
    // the exception names exactly the PowerShell always-ask entry, so it cannot widen to another one
    expect(Object.keys(ENTRY_CALL_MS).filter((entry) => outcome.entries.includes(entry))).toEqual(["always ask, PowerShell"]);
    expect(Object.keys(ENTRY_CALL_MS)).toEqual(["always ask, PowerShell"]);
    // and its bound is the ruled 100 ms, so a later raise of the number fails here
    expect(ENTRY_CALL_MS["always ask, PowerShell"]).toBe(100);
    // a reader may throw only for text it rejects outright; none should
    expect(outcome.threw).toEqual([]);
    if (timed) expect(outcome.slow).toEqual([]);
  }
  it("every entry point returns without throwing on the full corpus", () => checkCorpus(false), 600_000);
  it(`every entry point returns within ${CALL_MS} ms on every string (PowerShell always-ask: 100 ms)`,
    { timeout: 600_000, tags: ["perf-budget"] }, () => checkCorpus(true));
});
