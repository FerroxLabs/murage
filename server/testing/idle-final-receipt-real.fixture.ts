// SPDX-License-Identifier: AGPL-3.0-or-later
// Shutdown witness owner: q1026-w2final. Memory index and grant owner: scperf-p1. Split ruling: MAIN :30369.
import { execFileSync, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, fsyncSync, mkdtempSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, expect, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { forgetExclusionAddon } from "../engine-exclusion.ts";
import { ioBudget } from "../io-budget.ts";
import { ioMeterTotal, resetIoMeterForTest } from "../io-meter.ts";
import { appendMessage } from "../message-db.ts";
import { DatabaseSync } from "./sqlite-metered.ts";
import { stopWalMaintenance } from "../wal-maintenance.ts";
import { removeTempDirSync } from "./cleanup.ts";
import { setMemoryMode } from "../memory/repository.ts";
import { writeTinyModel } from "../memory/tiny-model-fixture.ts";
import { MemoryWorkerController } from "../memory/worker-controller.ts";


type Message = Record<string, unknown>;
type Event = { direction: "in" | "out"; at: number; message: Message };
type Run = {
  child: ChildProcess;
  events: Event[];
  /** The boot grant the controller forked it with (worker-controller.ts spawn: MURAGE_BG_BOOT). */
  boot?: number;
  exited?: { code: number | null; signal: string | null; at: number };
};
const fixture = vi.hoisted(() => ({
  preload: "", children: [] as Run[], wasm: false, library: "",
  beforeReceive: undefined as ((message: Message) => void) | undefined,
}));
vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const fork = ((file: string, args: string[], options: import("node:child_process").ForkOptions) => {
    const child = actual.fork(file, args, {
      ...options,
      execArgv: [...(options.execArgv ?? []), "--import", `data:text/javascript,${encodeURIComponent(fixture.preload)}`],
      env: { ...options.env, ...(fixture.wasm ? { MURAGE_MEMORY_BACKEND: "wasm" } : {}),
        ...(fixture.library ? { LD_PRELOAD: fixture.library } : {}) },
    });
    const run: Run = { child, events: [], boot: (JSON.parse(String(options.env?.MURAGE_BG_BOOT ?? "null")) as { bytes?: number } | null)?.bytes };
    fixture.children.push(run);
    child.on("message", (message: Message) => {
      run.events.push({ direction: "in", at: Date.now(), message });
      fixture.beforeReceive?.(message);
    });
    child.once("exit", (code, signal) => { run.exited = { code, signal, at: Date.now() }; });
    child.send = new Proxy(child.send, { apply(send, receiver, args) {
      run.events.push({ direction: "out", at: Date.now(), message: args[0] });
      return Reflect.apply(send, receiver, args);
    } });
    return child;
  }) as unknown as typeof actual.fork;
  return { ...actual, fork };
});

const root = mkdtempSync(join(tmpdir(), "idle-final-receipt-"));
const dbFile = join(DATA_DIR, "memory-index.db");
const modelDirectory = join(root, "model");
const previousMeter = process.env.MURAGE_ENGINE_EXCLUSION_PATH;
const realRead = Reflect.get(ioBudget, "read");
const realAdmissionRead = Reflect.get(ioBudget, "admissionRead");
const state = {
  live: undefined as MemoryWorkerController | undefined, manifest: undefined as ReturnType<typeof writeTinyModel> | undefined,
  idle: false, clockOffset: 10_000,
};
let foregroundBytes = 0;
let startedIdle = false;

beforeAll(() => {
  const binary = join(root, "meter.node");
  execFileSync("cc", ["-std=c11", "-D_GNU_SOURCE", "-O2", "-Wall", "-Werror", "-fPIC", "-shared", "-DNAPI_VERSION=9",
    "-I", resolve(dirname(process.execPath), "../include/node"), "native/engine-exclusion/exclusion.c", "native/engine-exclusion/meter.c", "-o", binary], { stdio: "pipe" });
  process.env.MURAGE_ENGINE_EXCLUSION_PATH = binary;
  forgetExclusionAddon();
  resetIoMeterForTest();
  state.manifest = writeTinyModel(modelDirectory);
});
beforeEach(async () => {
  closeDatabase();
  removeTempDirSync(DATA_DIR);
  mkdirSync(DATA_DIR, { recursive: true });
  setMemoryMode("capture");
  await stopWalMaintenance();
  const started = performance.now();
  const read = () => ({ at: state.clockOffset + Math.round(performance.now() - started), fsWriteBlocks: foregroundBytes / 512, cpuMicros: 0,
    // Admission reads the write meter only (memv2-D B1/I8: no OS counter): the fixture's foreground write is reported there too.
    meterBytes: foregroundBytes });
  Reflect.set(ioBudget, "read", read);
  Reflect.set(ioBudget, "admissionRead", read);
  state.idle = false;
  startedIdle = false;
  foregroundBytes = 0;
  state.clockOffset = 10_000;
  ioBudget.resetAdmissionForFixture();
  ioBudget.setIsIdle(() => state.idle);
  fixture.children.length = 0;
  fixture.preload = "";
  fixture.wasm = false;
  fixture.library = "";
  fixture.beforeReceive = undefined;
  forgetExclusionAddon();
  resetIoMeterForTest();
});
afterEach(async () => {
  const children = fixture.children.filter(run => !run.exited);
  await Promise.all(children.map(run => new Promise<void>(resolve => {
    run.child.once("exit", () => resolve());
    run.child.kill("SIGKILL");
  })));
  await state.live?.stop();
  state.live = undefined;
  closeDatabase();
  Reflect.set(ioBudget, "read", realRead);
  Reflect.set(ioBudget, "admissionRead", realAdmissionRead);
  ioBudget.setIsIdle(() => false);
  ioBudget.resetAdmissionForFixture();
});
afterAll(() => {
  if (previousMeter === undefined) delete process.env.MURAGE_ENGINE_EXCLUSION_PATH;
  else process.env.MURAGE_ENGINE_EXCLUSION_PATH = previousMeter;
  forgetExclusionAddon();
  resetIoMeterForTest();
  removeTempDirSync(root);
});

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const waitFor = (assertion: () => void, timeout = 40_000) => vi.waitFor(assertion, { timeout, interval: 25 });
const say = (id: number, text = `Remember fixture backup preference ${id}.`) => appendMessage("fixture-thread", {
  id: `fixture-message-${id}`, at: id + 1, role: "user", kind: "text", text,
});
const status = () => database().prepare("SELECT status FROM memory_jobs ORDER BY rowid").all().map(job => job.status);
const event = (run: Run, direction: Event["direction"], type: string) => run.events.find(e => e.direction === direction && e.message.type === type);
const chargeAck = (run: Run, charge: Message) => run.events.find(e => e.direction === "out" && e.message.type === "charge-ack"
  && ["helperRunId", "fileId", "attempt"].every(key => e.message[key] === charge[key]));
const accepted = (controller: MemoryWorkerController) => Reflect.get(controller, "childIo") as {
  receipts: { final: boolean; negotiated: boolean; bytes: number; blocks: number }; last?: string;
};
const meter = () => ioMeterTotal() !== null;
const failures = (controller: MemoryWorkerController) => ({
  initFailures: Reflect.get(controller, "initFailures"), respawnAt: Reflect.get(controller, "respawnAt"),
});
const formatTrace = (events: Event[]) => JSON.stringify(events.map(({ direction, at, message }) => ({
  direction, at: at - (events[0]?.at ?? at), type: message.type, purpose: message.purpose, outcome: message.outcome,
  ceiling: message.ceiling, bytes: message.type === "charge" ? message.bytes : undefined,
  granted: message.granted ?? (message.type === "bg-grant" ? message.ticket !== null : undefined),
})));
const diagnostics = (run: Run) => formatTrace(run.events.slice(-40));
function start(options: { idleStart?: boolean; wasm?: boolean; preload: string }) {
  state.idle = options.idleStart === true;
  startedIdle = state.idle;
  fixture.wasm = options.wasm === true;
  fixture.preload = options.preload;
  say(0);
  expect(meter()).toBe(true);
  state.live = new MemoryWorkerController({ startHoldMs: 0, modelDirectory, manifest: state.manifest, wasmIdleExitMs: 3_000 });
  state.live.start();
  return state.live;
}
// CHANGED-EXPECTATION (MAIN-RULING 2026-11-25T11:49:12Z, idle DO LESS 05:54:59Z; rewrite owner = q1022-idlequiet-opus). The ladder rows
// used to start their helper on an idle minute (the idle boot grant). DO LESS refuses that start, so each such row now (a) asserts the
// refusal: on the idle minute no helper starts and the capture is not done; then (b) the next ACTIVE minute makes exactly one ordinary
// start (1 MiB boot grant, not an idle start) and the capture lands there once; the owner leaves again on the next minute, and the
// drained helper asks its own idle exit (idle-exit-request, the request a helper sends when it has nothing
// left to do: worker.ts idleCheck). From the controller's answer on (askIdleExit: idle-exit, the quiet window, io-stop, the stall bound,
// FINAL, the receipt) every original assert of the row runs unchanged. Only the helper's ask is the fixture's; the controller is real.
const ASK_IDLE_EXIT = join(DATA_DIR, "ask-idle-exit");
async function firstRun() {
  if (startedIdle) {
    await sleep(2_500);
    expect({ helpers: fixture.children.length, captured: status().includes("complete") },
      "CHANGED-EXPECTATION (a): on an idle minute no helper starts and nothing is captured (DO LESS)").toEqual({ helpers: 0, captured: false });
    state.idle = false;
    state.clockOffset += 60_000;
    await waitFor(() => expect(fixture.children).toHaveLength(1), 75_000);
    const run = fixture.children[0]!;
    expect({ boot: run.boot, idleStart: Reflect.get(state.live!, "idleStartChild") === run.child },
      "CHANGED-EXPECTATION (b): the next active minute makes one ordinary start").toEqual({ boot: 1024 * 1024, idleStart: false });
    // (the capture lands on the active minute, once, and its index batch with it; an idle exit is refused while a capture is owed or
    // an index batch is in flight)
    await waitFor(() => {
      expect(status(), diagnostics(run)).toEqual(["complete"]);
      expect(event(run, "in", "index-result"), diagnostics(run)).toBeDefined();
    }, 75_000);
    state.idle = true;
    state.clockOffset += 60_000;
    writeFileSync(ASK_IDLE_EXIT, "");
    return run;
  }
  await waitFor(() => expect(fixture.children).toHaveLength(1));
  return fixture.children[0]!;
}
async function indexed(run: Run) {
  await waitFor(() => {
    expect(status(), diagnostics(run)).toEqual(["complete"]);
    expect(event(run, "in", "index-result"), diagnostics(run)).toBeDefined();
  });
}
async function beginCheckpoint(controller: MemoryWorkerController, run: Run, marker: string) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const checkpoint = controller.requestCheckpoint();
    await Promise.race([checkpoint, waitFor(() => expect(existsSync(marker)).toBe(true), 1_000).catch(() => {})]);
    if (existsSync(marker)) return;
    await checkpoint;
    await sleep(25);
  }
  expect(existsSync(marker), diagnostics(run)).toBe(true);
}
function writePressure(bytes: Buffer) {
  ioBudget.admissionState();
  const before = process.resourceUsage().fsWrite;
  const fd = openSync(join(root, "foreground-pressure"), "w");
  try { writeFileSync(fd, bytes); fsyncSync(fd); }
  finally { closeSync(fd); }
  foregroundBytes += (process.resourceUsage().fsWrite - before) * 512;
}
async function noGrant(controller: MemoryWorkerController) {
  state.idle = true;
  await waitFor(() => expect(Reflect.get(controller, "helperGrants").size).toBe(0));
}
function entryRows(message: number) {
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    return db.prepare("SELECT id, version FROM entries WHERE text LIKE ? ORDER BY id, version").all(`%fixture backup preference ${message}.%`)
      .map(row => ({ id: String(row.id), version: Number(row.version) }));
  } finally { db.close(); }
}
function indexText() {
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try { return db.prepare("SELECT text FROM entries ORDER BY id").all().map(row => String(row.text)); }
  finally { db.close(); }
}
const preload = (source: string) => `
  import { existsSync, writeFileSync, writeSync } from "node:fs";
  import { MemoryIndex } from ${JSON.stringify(pathToFileURL(resolve("server/memory/index.ts")).href)};
  import { IndexWalWriter, walTestHooks } from ${JSON.stringify(pathToFileURL(resolve("server/memory/index-wal.ts")).href)};
  import { MemoryEmbeddings } from ${JSON.stringify(pathToFileURL(resolve("server/memory/embeddings.ts")).href)};
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const block = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  const prepare = MemoryIndex.prototype.prepareExit;
  let sealing = false;
  // (CHANGED-EXPECTATION above: once the test says the owner has left, the helper asks its own idle exit until the controller answers)
  const askTimer = setInterval(() => { if (existsSync(${JSON.stringify(ASK_IDLE_EXIT)})) process.send?.({ type: "idle-exit-request" }); }, 500);
  askTimer.unref();
  process.on("message", message => { if (message?.type === "idle-exit" || message?.type === "io-stop") clearInterval(askTimer); });
  MemoryIndex.prototype.prepareExit = async function () {
    sealing = true;
    try { return await prepare.call(this); }
    finally { sealing = false; }
  };
  ${source}
`;
const sameReceipt = (controller: MemoryWorkerController, io: ReturnType<typeof accepted>, run: Run) => ({
  code: run.exited?.code,
  signal: run.exited?.signal,
  final: io.receipts.final,
  meter: meter(),
  ...failures(controller),
});
const finalExit = { code: 0, signal: null, final: true, meter: true, initFailures: 0, respawnAt: 0 };

const stalledBeforeSeal = (source: string) => preload(`
  MemoryIndex.prototype.prepareExit = async function () { ${source} return prepare.call(this); };
`);

export {
  chargeAck,
  accepted, ASK_IDLE_EXIT, beginCheckpoint, dbFile, diagnostics, entryRows, event, failures, finalExit, firstRun,
  fixture, formatTrace, indexed, indexText, meter, modelDirectory, noGrant, preload, root, sameReceipt, say,
  sleep, stalledBeforeSeal, start, state, status, waitFor, writePressure, type Event, type Message, type Run,
};
