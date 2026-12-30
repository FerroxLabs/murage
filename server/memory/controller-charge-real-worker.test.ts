// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The production controller and its real helper agree on the opening checkpoint charge's identity.
// MAIN :25558, 918340aea0 and b15fd9d34f retired the helper boot grant and time-based refusal.
import type { ChildProcess, ForkOptions } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { appendMessage } from "../message-db.ts";
import { SERVER_ROOT } from "../proxy-paths.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { setMemoryMode } from "./repository.ts";
import { MemoryWorkerController } from "./worker-controller.ts";
import { ownerMemoryTicket } from "./authority.ts";
import { memoryOwnerRoute } from "./settings.ts";
import { FTS_SEGMENT_LIMIT } from "./segment-limit.ts";

type Msg = { type: string; [key: string]: unknown };
const fixture = vi.hoisted(() => ({ seen: [] as Msg[], acks: [] as Msg[], debits: [] as number[], before: 0, stderr: "", invalid: false,
  preload: null as string | null, onMessage: null as ((message: Msg) => void) | null,
  sent: [] as Msg[], dropGateClear: false }));
vi.mock("node:child_process", async original => {
  const actual = await original<typeof import("node:child_process")>();
  return { ...actual, fork(file: string, args: string[], options: ForkOptions): ChildProcess {
    const preload = fixture.preload;
    fixture.preload = null;
    const child = actual.fork(file, args, preload
      ? { ...options, execArgv: [...options.execArgv!, "--import", preload] } : options);
    const emit = child.emit.bind(child);
    child.emit = (event: string | symbol, ...args: unknown[]) => {
      if (event === "message" && (args[0] as Msg).type === "gate-clear" && fixture.dropGateClear) {
        fixture.seen.push(args[0] as Msg);
        return true;
      }
      return emit(event, ...args);
    };
    child.stderr!.on("data", data => { fixture.stderr = (fixture.stderr + data).slice(-2000); });
    child.on("message", (message: Msg) => {
      fixture.seen.push({ ...message });
      fixture.onMessage?.(message);
      if (message.type === "charge") {
        fixture.before = workerBytes();
        if (fixture.invalid) message.bytes = -1;
      }
    });
    child.send = new Proxy(child.send, { apply(send, receiver, args) {
      const message = args[0] as Msg;
      fixture.sent.push(message);
      if (message.type === "charge-ack") {
        fixture.acks.push(message);
        fixture.debits.push(workerBytes() - fixture.before);
      }
      return Reflect.apply(send, receiver, args);
    } });
    return child;
  } };
});

let controller: MemoryWorkerController;
beforeEach(() => {
  closeDatabase();
  removeTempDirSync(DATA_DIR);
  mkdirSync(DATA_DIR, { recursive: true });
  setMemoryMode("active");
  fixture.seen = [];
  fixture.acks = [];
  fixture.debits = [];
  fixture.stderr = "";
  Object.assign(fixture, { invalid: false, preload: null, onMessage: null, sent: [], dropGateClear: false });
  controller = new MemoryWorkerController({ startHoldMs: 0 });
});
afterEach(async () => { await controller.stop(); closeDatabase(); });

const charges = () => fixture.seen.filter(event => event.type === "charge");
const initialised = () => fixture.seen.some(event => event.type === "initialised");
const workerBytes = () => (controller as unknown as { workerBytes: number }).workerBytes;
async function start() {
  controller.start();
  controller.warmForIntent();
  await vi.waitFor(() => expect(charges().length, fixture.stderr).toBeGreaterThan(0), { timeout: 15_000 });
  return charges()[0]!;
}

it.each([
  { from: "home with TEMP underneath", home: true, relative: false },
  { from: "Work with relative TEMP", home: false, relative: true },
  { from: "Work with absolute TEMP", home: false, relative: false },
])("a launch from $from captures memory and releases the helper before handover", async ({ home, relative }) => {
  const before = process.cwd();
  const root = mkdtempSync(join(homedir(), "temp-"));
  const work = home ? homedir() : join(root, "Work");
  const temp = home ? root : join(root, "Temp");
  if (!home) {
    mkdirSync(work);
    mkdirSync(temp);
  }
  const setting = home ? temp : relative ? join("..", "Temp") : temp + sep;
  const script = join(DATA_DIR, "launch.mjs");
  const report = join(DATA_DIR, "launch.json");
  writeFileSync(script, `
    import { writeFileSync } from "node:fs";
    import { tmpdir } from "node:os";
    const { TEMP, TMP, TMPDIR } = process.env;
    writeFileSync(${JSON.stringify(report)}, JSON.stringify({ cwd: process.cwd(), temp: tmpdir(), pid: process.pid, TEMP, TMP, TMPDIR }));
  `);
  fixture.preload = pathToFileURL(script).href;
  try {
    process.chdir(work);
    for (const key of ["TEMP", "TMP", "TMPDIR"]) vi.stubEnv(key, setting);
    setMemoryMode("capture");
    appendMessage("thread", { id: "message", at: 1, role: "user", kind: "text", text: "Remember the garden gate." });
    controller.start();
    const captured = () => database().prepare("SELECT status FROM memory_jobs").get()?.status === "complete";
    await vi.waitFor(() => expect(captured() || !!controller.error || fixture.seen.some(m => m.type === "error")).toBe(true), { timeout: 20_000 });
    const launch = JSON.parse(readFileSync(report, "utf8"));
    const expected = relative ? temp : setting;
    if (!home) expect(launch).toMatchObject({ TEMP: expected, TMP: expected, TMPDIR: expected });
    expect(process.env).toMatchObject({ TEMP: setting, TMP: setting, TMPDIR: setting });
    expect(realpathSync(launch.temp)).toBe(realpathSync(temp));
    expect({ captured: captured(), cwd: realpathSync(launch.cwd) }, controller.error ?? fixture.stderr).toEqual({ captured: true, cwd: realpathSync(SERVER_ROOT) });
    const child = Reflect.get(controller, "child") as ChildProcess;
    expect(child.pid).toBe(launch.pid);
    expect(child.exitCode).toBeNull();
    expect(await controller.haltHelper()).toBe(true);
    expect(child.exitCode).toBe(0);
  } finally {
    process.chdir(before);
    vi.unstubAllEnvs();
  }
});

it("a real helper's open charge is granted by the controller's handler, and the ack names the charge", async () => {
  const charge = await start();
  expect(charge).toMatchObject({ opening: true, helperRunId: expect.any(String), fileId: expect.any(String), attempt: expect.any(Number) });
  expect(fixture.acks[0]).toEqual({ type: "charge-ack", helperRunId: charge.helperRunId, fileId: charge.fileId, attempt: charge.attempt, granted: true });
  await vi.waitFor(() => expect(initialised(), fixture.stderr).toBe(true), { timeout: 20_000 });
  expect(fixture.debits).toEqual(charges().map(message => Number(message.bytes)));
}, 60_000);

it("control: an invalid open charge is refused, and the helper still owes the open check", async () => {
  fixture.invalid = true;
  const charge = await start();
  expect(fixture.acks[0]).toEqual({ type: "charge-ack", helperRunId: charge.helperRunId, fileId: charge.fileId, attempt: charge.attempt, granted: false });
  await vi.waitFor(() => expect(charges().length, fixture.stderr).toBeGreaterThan(1), { timeout: 10_000 });
  expect(fixture.acks.every(event => event.granted === false)).toBe(true);
  expect(initialised()).toBe(false);
  expect(fixture.debits).toEqual(charges().map(() => 0));
}, 60_000);

const indexPath = join(DATA_DIR, "memory-index.db");
const oldWords = "willow lantern fixture";
const nextWords = "cedar compass fixture";
function indexContains(text: string) {
  return ["", "-wal", "-shm"].some(suffix => {
    try { return readFileSync(indexPath + suffix).includes(text); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  });
}
const ownerAction = (ticket: object, body: unknown) => memoryOwnerRoute("/api/memory/action", body, ticket, { bots: [], groups: [] });
const transcript = () => JSON.stringify(fixture.seen.slice(-20).map(m => [m.type, m.failed, m.on])) + fixture.stderr;
const status = (id: string) => database().prepare("SELECT lexical_status FROM memory_projection_receipts WHERE record_id=?").get(id)?.lexical_status;

// Load an old-style segment pile into the real SQLite file between two batches.
// The fixture runs under the worker's write slot. Calls to applyBatch, maintenanceStep,
// the WAL stop and every IPC handler are production code.
function loadLegacyPile(segments: number) {
  const script = join(DATA_DIR, "legacy-segments.mjs");
  writeFileSync(script, `
    import { MemoryIndex } from ${JSON.stringify(new URL("./index.ts", import.meta.url).href)};
    const apply = MemoryIndex.prototype.applyBatch;
    let loaded = false;
    MemoryIndex.prototype.applyBatch = function (records) {
      if (!loaded && records.some(record => record.text === ${JSON.stringify(nextWords)})) {
        loaded = true;
        const db = this.db;
        db.exec("INSERT INTO lexical(lexical,rank) VALUES('automerge',0),('crisismerge',100000)");
        const insert = db.prepare("INSERT INTO lexical(id,version,text) VALUES(?,1,'fixture filler')");
        for (let i = 0; i < ${segments}; i++) insert.run("legacy-" + i);
        const checkpoint = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
        if (checkpoint.busy !== 0) throw new Error("fixture: legacy segments were not checkpointed");
        if (this.segmentCount("lexical") < ${segments}) throw new Error("fixture: missing legacy segments");
        // The WAL admission of the first merge is refused. Maintenance either
        // stops at the real segment limit or asks for a real drain and retries.
        const admit = this.writer.admit.bind(this.writer);
        let refused = 0;
        this.writer.admit = (kind, reserve) => kind === "merge" && refused++ < 2 ? false : admit(kind, reserve);
      }
      return apply.call(this, records);
    };
  `);
  fixture.preload = pathToFileURL(script).href;
}

async function startWithIndexedRecord(segments: number) {
  loadLegacyPile(segments);
  const ticket = ownerMemoryTicket();
  await start();
  const saved = await remember(ticket, "initial-record", oldWords);
  await vi.waitFor(() => expect(status(saved.id), fixture.stderr).toBe("indexed"), { timeout: 15_000 });
  expect(indexContains(oldWords)).toBe(true);
  return { ticket, saved };
}

async function remember(ticket: object, actionId: string, text: string) {
  const saved = await ownerAction(ticket, { action: "remember", actionId, text });
  if (!("record" in saved) || !saved.record) throw new Error("fixture: missing saved record");
  return saved.record;
}

it("finishes a Forget after a real helper stops during maintenance with a batch handed back", async () => {
  const { ticket, saved } = await startWithIndexedRecord(FTS_SEGMENT_LIMIT - 96);
  let forget: ReturnType<typeof ownerAction> | undefined;
  fixture.onMessage = (message) => {
    if (message.type === "index-stop" && !forget) forget = ownerAction(ticket, { action: "forget", kind: "record", id: saved.id });
  };
  const next = await remember(ticket, "next-record", nextWords);
  await vi.waitFor(() => expect(forget, transcript()).toBeDefined(), { timeout: 15_000 });
  expect(await forget).toMatchObject({ status: "excluded", derivedCleanup: "pending" });
  const returned = fixture.seen.findIndex(m => m.type === "index-result" && m.failed === "segment-gate");
  const stopped = fixture.seen.findIndex(m => m.type === "index-stop");
  expect(returned).toBeGreaterThan(-1);
  expect(stopped).toBeGreaterThan(returned);
  const report = fixture.seen[stopped]!;
  expect(report.stop ?? report).toMatchObject({ kind: "merge", reason: "segment_limit:lexical" });
  expect(fixture.seen.slice(returned, stopped).some(m => m.type === "gate-clear")).toBe(false);
  await vi.waitFor(() => {
    expect({ receipt: status(saved.id), containsWords: indexContains(oldWords), retained: status(next.id) }, "Forget finishes in the running app and other index work continues")
      .toEqual({ receipt: "deleted", containsWords: false, retained: "indexed" });
  }, { timeout: 15_000 });
}, 60_000);

it("matches the real helper's WAL drain requests to their acknowledgements", async () => {
  const { ticket } = await startWithIndexedRecord(60);
  await remember(ticket, "next-record", nextWords);
  const drains = () => fixture.seen.filter(m => m.type === "wal-drain");
  await vi.waitFor(() => expect(drains().map(m => m.on), transcript()).toEqual([true, false]), { timeout: 15_000 });
  const requests = drains();
  expect(fixture.sent.filter(m => m.type === "wal-drain-ack").map(m => m.requestId), "ack identifies the drain").toEqual(requests.map(m => m.requestId));
}, 60_000);

it("retries the handed-back batch when the real helper's gate-clear is dropped", async () => {
  const { ticket } = await startWithIndexedRecord(60);
  fixture.dropGateClear = true;
  const next = await remember(ticket, "next-record", nextWords);
  await vi.waitFor(() => expect(fixture.seen.some(m => m.type === "gate-clear"), transcript()).toBe(true), { timeout: 20_000 });
  expect(fixture.seen.some(m => m.type === "index-result" && m.failed === "segment-gate")).toBe(true);
  await vi.waitFor(() => expect(status(next.id), "the controller retries without a clear message or an outside wake").toBe("indexed"), { timeout: 35_000 });
}, 80_000);
