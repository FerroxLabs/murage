// SPDX-License-Identifier: AGPL-3.0-or-later
// Shutdown witness owner: q1026-w2final. Memory index and grant owner: scperf-p1. Split ruling: MAIN :30369.
import {
  accepted, ASK_IDLE_EXIT, dbFile, diagnostics, entryRows, event, finalExit, firstRun, fixture,
  chargeAck, formatTrace, indexed, indexText, meter, modelDirectory, preload, root, sameReceipt, say, sleep,
  stalledBeforeSeal, start, state, status, waitFor, writePressure, type Message, type Run,
} from "../testing/idle-final-receipt-real.fixture.ts";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { database } from "../database.ts";
import { ioBudget } from "../io-budget.ts";
import { appendMessage } from "../message-db.ts";
import { DatabaseSync } from "../testing/sqlite-metered.ts";
import { MemoryWorkerController } from "./worker-controller.ts";

const hangExit = preload(`
  const exit = process.exit;
  process.exit = code => {
    if (code === 0) { setInterval(() => {}, 1000); return; }
    exit.call(process, code);
  };
`);

it.each(["stop"] as ("stop" | "ladder")[])("W10 %s: the controller releases a worker that hangs after FINAL", async (entry) => {
  const controller = start({ preload: hangExit, idleStart: entry === "ladder" });
  const run = await firstRun();
  if (entry === "ladder") {
    await waitFor(() => expect(event(run, "out", "idle-exit"), diagnostics(run)).toBeDefined());
    expect(status()).toEqual(["complete"]);
  } else await indexed(run);
  const io = accepted(controller);
  const stopped = entry === "stop" ? controller.stop() : undefined;
  await waitFor(() => expect(io.receipts.final, diagnostics(run)).toBe(true));
  const ack = event(run, "out", "io-final-ack")!;
  await waitFor(() => expect(run.exited?.signal, diagnostics(run)).toBe("SIGKILL"), 8_000);
  expect(run.exited!.at - ack.at).toBeGreaterThanOrEqual(4_950);
  expect(run.exited!.at - ack.at).toBeLessThan(6_500);
  expect(sameReceipt(controller, io, run)).toEqual({ ...finalExit, code: null, signal: "SIGKILL" });
  if (entry === "stop") expect(indexText().join(" ")).toContain("fixture backup preference 0");
  else {
    expect(statSync(dbFile + "-wal").size).toBe(0);
    fixture.preload = "";
    say(1);
    await waitFor(() => expect(status()).toEqual(["complete", "complete"]), 65_000);
    expect(fixture.children.length).toBeGreaterThan(1);
  }
  await stopped;
}, 205_000);

async function dirtyIdleStart(delaySeal = 0, extra = "") {
  state.clockOffset = 53_000;
  ioBudget.resetAdmissionForFixture();
  const controller = start({ idleStart: true, preload: preload(`
    const charge = IndexWalWriter.prototype.chargeBeforeAttempt;
    let delayed = false, delayedOpen = false;
    IndexWalWriter.prototype.chargeBeforeAttempt = async function (bytes) {
      if (!sealing && bytes > 0 && !delayedOpen) { delayedOpen = true; await wait(8_000); }
      if (${delaySeal} && sealing && !delayed) {
        delayed = true;
        await wait(${delaySeal});
      }
      return charge.call(this, bytes);
    };
    ${extra}
  `) });
  let switched = false;
  fixture.beforeReceive = message => {
    if (message.type === "ready") state.idle = false;
    if (message.type === "charge" && message.opening === true && Number(message.bytes) > 0 && !switched) {
      switched = true;
      writePressure(Buffer.alloc(1024 * 1024, 1));
      state.idle = true;
    }
  };
  const run = await firstRun();
  await waitFor(() => expect(status()).toEqual(["complete"]));
  await waitFor(() => expect(event(run, "out", "idle-exit"), diagnostics(run)).toBeDefined());
  const asked = event(run, "out", "idle-exit")!;
  const io = accepted(controller);
  expect(statSync(dbFile + "-wal").size).toBeGreaterThan(0);
  expect(run.events.some(e => e.direction === "out" && e.message.type === "bg-grant" && e.message.ticket === null)).toBe(true);
  fixture.beforeReceive = undefined;
  return { controller, run, asked, io };
}

it.skip("W1b ladder: a controller-initiated exit seal completes after the ladder's quiet window", async () => {
  const { controller, run, asked, io } = await dirtyIdleStart(180_000);
  fixture.preload = "";
  state.idle = false;
  say(1);
  await waitFor(() => expect(run.exited, diagnostics(run)).toBeDefined(), 216_000);
  console.log("[W1b production IPC]", formatTrace(run.events));
  expect(sameReceipt(controller, io, run), diagnostics(run)).toEqual(finalExit);
  const stop = event(run, "out", "io-stop")!;
  const receipt = run.events.find(e => e.direction === "in" && e.message.final === true)!;
  expect({
    neededForStartWindow: Boolean(stop && stop.at - asked.at >= 119_000),
    sealPassedQuiet: Boolean(stop && receipt.at - stop.at >= 59_000),
    outcome: receipt.message.outcome,
    acceptedBytes: io.receipts.bytes,
    acknowledged: Boolean(event(run, "out", "io-final-ack")),
    sealCharged: run.events.some(e => e.direction === "out" && (e.message.ticket as Message | undefined)?.purpose === "exit-seal"),
    walBytes: statSync(dbFile + "-wal", { throwIfNoEntry: false })?.size ?? 0,
  }).toEqual({
    neededForStartWindow: true, sealPassedQuiet: true, outcome: "sealed",
    acceptedBytes: receipt.message.ioBytes, acknowledged: true, sealCharged: true, walBytes: 0,
  });
  expect(io.last).toBe("sealed");
  const reopened = new DatabaseSync(dbFile, { readOnly: true });
  try { expect(reopened.prepare("SELECT value FROM index_meta WHERE key='wal_check'").get()).toBeDefined(); }
  finally { reopened.close(); }
  await waitFor(() => expect(status()).toEqual(["complete", "complete"]), 65_000);
  expect(fixture.children.length).toBeGreaterThan(1);
}, 390_000);

function slowCheckpointLibrary(marker: string) {
  const source = join(root, "slow-checkpoint.c");
  const library = join(root, "slow-checkpoint.so");
  writeFileSync(source, `
    #define _GNU_SOURCE
    #include <dlfcn.h>
    #include <errno.h>
    #include <stdio.h>
    #include <string.h>
    #include <sys/types.h>
    #include <time.h>
    #include <unistd.h>

    static unsigned int slowed;
    static void pause_page(int fd) {
      const char *suffix = "/memory-index.db";
      if (slowed >= 5 || access(${JSON.stringify(marker)}, F_OK) != 0) return;
      char link[64], path[4096];
      snprintf(link, sizeof link, "/proc/self/fd/%d", fd);
      ssize_t n = readlink(link, path, sizeof(path) - 1);
      size_t length = strlen(suffix);
      if (n < (ssize_t)length || memcmp(path + n - length, suffix, length) != 0) return;
      ++slowed;
      struct timespec wait = { 40, 0 };
      while (nanosleep(&wait, &wait) == -1 && errno == EINTR) {}
    }
    ssize_t pwrite(int fd, const void *buf, size_t n, off_t offset) {
      ssize_t (*next)(int, const void *, size_t, off_t) = dlsym(RTLD_NEXT, "pwrite");
      ssize_t result = next(fd, buf, n, offset);
      if (result > 0) pause_page(fd);
      return result;
    }
    ssize_t pwrite64(int fd, const void *buf, size_t n, off64_t offset) {
      ssize_t (*next)(int, const void *, size_t, off64_t) = dlsym(RTLD_NEXT, "pwrite64");
      ssize_t result = next(fd, buf, n, offset);
      if (result > 0) pause_page(fd);
      return result;
    }
  `);
  execFileSync("cc", ["-Wall", "-Werror", "-O2", "-fPIC", "-shared", source, "-ldl", "-o", library], { stdio: "pipe" });
  return library;
}

it.skipIf(process.platform !== "linux")("W8 stop: a synchronous checkpoint makes disk progress past 120 seconds", async () => {
  const marker = join(DATA_DIR, "inside-checkpoint");
  const armed = join(DATA_DIR, "arm-slow-checkpoint");
  fixture.library = slowCheckpointLibrary(marker);
  const controller = start({ preload: preload(`
    walTestHooks.checkpoint = (db, mode) => {
      if (existsSync(${JSON.stringify(armed)}) && mode === "PASSIVE" && !globalThis.delayed) {
        globalThis.delayed = true;
        writeFileSync(${JSON.stringify(marker)}, "");
      }
      return db.prepare("PRAGMA wal_checkpoint(" + mode + ")").get();
    };
  `) });
  const run = await firstRun();
  await indexed(run);
  const reader = new DatabaseSync(dbFile, { readOnly: true });
  let closed = false;
  try {
    reader.exec("BEGIN");
    reader.prepare("SELECT count(*) FROM entries").get();
    fixture.beforeReceive = message => {
      if (closed || message.type !== "charge" || Number(message.bytes) < 32 * 1024) return;
      reader.exec("ROLLBACK");
      reader.close();
      closed = true;
      writeFileSync(armed, "");
    };
    const payload = Array.from({ length: 950 }, (_, i) => `fixture checkpoint token ${i}`).join(" ");
    say(1, payload);
    await waitFor(() => expect(existsSync(marker), diagnostics(run)).toBe(true));
  } finally {
    if (!closed) reader.close();
    fixture.beforeReceive = undefined;
  }
  const io = accepted(controller);
  const began = Date.now();
  const stopped = controller.stop();
  const firstWrite = statSync(dbFile, { bigint: true }).mtimeNs;
  await waitFor(() => expect(run.exited, diagnostics(run)).toBeDefined(), 230_000);
  expect(sameReceipt(controller, io, run), diagnostics(run)).toEqual(finalExit);
  expect(run.exited!.at - began).toBeGreaterThanOrEqual(198_000);
  expect(statSync(dbFile, { bigint: true }).mtimeNs).toBeGreaterThan(firstWrite);
  const final = run.events.find(e => e.direction === "in" && e.message.final === true)!;
  expect(["clean", "sealed"]).toContain(final.message.outcome);
  expect(indexText().join(" ")).toContain("fixture backup preference 0");
  await stopped;
}, 280_000);

it.skip.each([10, 1_000])("W7 T%i: a late clean idle exit writes no index frame and rest starts at exit", async (threads) => {
  for (let i = 0; i < threads; i++) {
    appendMessage(`history-${i}`, { id: `history-message-${i}`, at: i + 1, role: "user", kind: "text", text: `History entry ${i}` });
  }
  database().prepare("DELETE FROM memory_jobs").run();
  ioBudget.resetAdmissionForFixture();
  const controller = start({ idleStart: true, preload: stalledBeforeSeal("await wait(70_000);") });
  const run = await firstRun();
  await waitFor(() => expect(event(run, "out", "idle-exit"), diagnostics(run)).toBeDefined());
  const io = accepted(controller);
  const before = [dbFile, dbFile + "-wal"].map(path => statSync(path, { bigint: true, throwIfNoEntry: false }));
  await waitFor(() => expect(run.exited, diagnostics(run)).toBeDefined(), 90_000);
  expect(sameReceipt(controller, io, run), diagnostics(run)).toEqual(finalExit);
  const final = run.events.find(e => e.direction === "in" && e.message.final === true)!;
  expect(final.message.outcome).toBe("clean");
  expect(io.last).toBe("clean");
  expect(run.exited!.at - event(run, "out", "idle-exit")!.at).toBeGreaterThanOrEqual(69_950);
  expect([dbFile, dbFile + "-wal"].map(path => statSync(path, { bigint: true, throwIfNoEntry: false })).map(stat => [stat?.size, stat?.mtimeNs]))
    .toEqual(before.map(stat => [stat?.size, stat?.mtimeNs]));
  const rest = Reflect.get(controller, "idleRestUntil");
  expect(rest - run.exited!.at).toBeGreaterThanOrEqual(29_950);
  expect(rest - run.exited!.at).toBeLessThan(30_100);
  fixture.preload = "";
  say(1);
  await waitFor(() => expect(status()).toEqual(["complete", "complete"]), 75_000);
  expect(fixture.children[1]!.events[0]!.at).toBeGreaterThanOrEqual(rest);
}, 290_000);

it("W9b stop: a dirty WAL whose truncate is busy reports unknown without a failed start", async () => {
  const controller = start({ preload: "" });
  const run = await firstRun();
  await indexed(run);
  const reader = new DatabaseSync(dbFile, { readOnly: true });
  const io = accepted(controller);
  try {
    reader.exec("BEGIN");
    reader.prepare("SELECT count(*) FROM entries").get();
    const stopped = controller.stop();
    await waitFor(() => expect(run.exited, diagnostics(run)).toBeDefined(), 85_000);
    expect(sameReceipt(controller, io, run), diagnostics(run)).toEqual({ ...finalExit, final: false, meter: false });
    expect({ last: io.last, wal: statSync(dbFile + "-wal").size > 0 }).toEqual({ last: "unsealed:busy", wal: true });
    expect(indexText().join(" ")).toContain("fixture backup preference 0");
    await stopped;
  } finally {
    reader.close();
  }
}, 140_000);

it.skip("W9a ladder: an unneeded idle slot retries its refused exit seal at the next admission", async () => {
  const { controller, run, io } = await dirtyIdleStart();
  await waitFor(() => {
    expect(run.events.some(e => e.direction === "in" && e.message.type === "bg-grant-request" && e.message.purpose === "exit-seal")).toBe(true);
    const seal = run.events.findIndex(e => e.direction === "in" && e.message.purpose === "exit-seal");
    expect(run.events.slice(seal + 1).find(e => e.direction === "out" && e.message.type === "bg-grant")?.message.ticket).toBeNull();
  });
  await waitFor(() => expect(run.exited, diagnostics(run)).toBeDefined(), 75_000);
  expect(sameReceipt(controller, io, run), diagnostics(run)).toEqual(finalExit);
  expect(io.last).toBe("sealed");
  expect(ioBudget.admissionIdle()).toBe(true);
  expect(event(run, "out", "io-stop")).toBeUndefined();
  expect(statSync(dbFile + "-wal").size).toBe(0);
  expect(run.events.some(e => e.direction === "out" && (e.message.ticket as Message | undefined)?.purpose === "exit-seal")).toBe(true);
}, 225_000);

it("W11 stop: io-stop during a real in-flight index open waits for the open's held check and seals FINAL after it", async () => {
  const entered = join(DATA_DIR, "open-entered"), left = join(DATA_DIR, "open-left");
  const controller = start({ preload: preload(`
    let held = false;
    walTestHooks.afterFirstOpenTxn = () => { held = true; };
    const check = IndexWalWriter.prototype.check;
    IndexWalWriter.prototype.check = async function (...args) {
      if (!held || globalThis.openHeld) return check.apply(this, args);
      globalThis.openHeld = true;
      writeFileSync(${JSON.stringify(entered)}, "");
      await wait(12_000);
      try { return await check.apply(this, args); }
      finally { writeFileSync(${JSON.stringify(left)}, String(Date.now())); }
    };
  `) });
  const run = await firstRun();
  await waitFor(() => expect(existsSync(entered), diagnostics(run)).toBe(true));
  const io = accepted(controller);
  const began = Date.now();
  const stopped = controller.stop();
  await waitFor(() => expect(run.exited, diagnostics(run)).toBeDefined(), 60_000);
  const receipt = run.events.find(e => e.direction === "in" && e.message.final === true);
  expect(sameReceipt(controller, io, run), diagnostics(run)).toEqual(finalExit);
  expect({
    heldWriteSettled: existsSync(left),
    receiptAfterHeldWrite: Boolean(receipt && existsSync(left) && receipt.at >= Number(readFileSync(left, "utf8"))),
    stopWasDuringHold: existsSync(left) && Number(readFileSync(left, "utf8")) - began >= 5_000,
    outcome: receipt?.message.outcome,
  }, diagnostics(run)).toEqual({ heldWriteSettled: true, receiptAfterHeldWrite: true, stopWasDuringHold: true, outcome: "sealed" });
  await stopped;
}, 100_000);

it("W1a stop: a named index batch paused 10 s per slice for 150 s settles before FINAL", async () => {
  const armed = join(DATA_DIR, "arm-slow-write");
  const writing = join(DATA_DIR, "slow-write-entered");
  const settled = join(DATA_DIR, "slow-write-settled");
  const swept = join(DATA_DIR, "slow-write-age-sweep-done");
  const attempts = join(DATA_DIR, "slow-write-attempts");
  const controller = start({ preload: preload(`
    const charge = IndexWalWriter.prototype.chargeBeforeAttempt;
    let writer, paused = false, slices = 0;
    const results = [];
    IndexWalWriter.prototype.chargeBeforeAttempt = function (bytes) { writer = this; return charge.call(this, bytes); };
    const sweep = MemoryIndex.prototype.sweepAgeRowids;
    MemoryIndex.prototype.sweepAgeRowids = function (...args) {
      const result = sweep.apply(this, args);
      if (result.done) writeFileSync(${JSON.stringify(swept)}, "");
      return result;
    };
    const applyBatch = MemoryIndex.prototype.applyBatch;
    MemoryIndex.prototype.applyBatch = async function (...args) {
      if (!existsSync(${JSON.stringify(armed)})) return applyBatch.apply(this, args);
      if (!paused) {
        paused = true;
        writeFileSync(${JSON.stringify(writing)}, String(Date.now()));
        for (; slices < 15; slices++) {
          await wait(10_000);
          if (!(await charge.call(writer, 4096))) break;
        }
      }
      const result = await applyBatch.apply(this, args);
      results.push(result);
      writeFileSync(${JSON.stringify(attempts)}, JSON.stringify(results));
      if (result.status === "done") writeFileSync(${JSON.stringify(settled)}, JSON.stringify({ at: Date.now(), slices }));
      return result;
    };
  `) });
  const run = await firstRun();
  await indexed(run);
  await waitFor(() => expect(existsSync(swept), diagnostics(run)).toBe(true));
  await waitFor(async () => expect(await controller.requestCheckpoint(), diagnostics(run)).toBe(true));
  writeFileSync(armed, "");
  say(1);
  await waitFor(() => expect(existsSync(writing), diagnostics(run)).toBe(true), 60_000);
  const batch = run.events.filter(e => e.direction === "out" && e.message.type === "index").at(-1);
  const io = accepted(controller);
  const began = Date.now();
  const stopped = controller.stop();
  await waitFor(() => expect(run.exited, diagnostics(run)).toBeDefined(), 200_000);
  console.log("[W1a production IPC]", formatTrace(run.events));
  expect(sameReceipt(controller, io, run), diagnostics(run)).toEqual(finalExit);
  expect({ midWrite: began - Number(readFileSync(writing, "utf8")) < 30_000, waited: run.exited!.at - began >= 115_000 }).toEqual({ midWrite: true, waited: true });

  const stop = event(run, "out", "io-stop");
  expect(typeof batch?.message.requestId, diagnostics(run)).toBe("string");
  expect(stop?.message.batch, diagnostics(run)).toBe(batch?.message.requestId);
  expect(existsSync(settled), readFileSync(attempts, "utf8")).toBe(true);
  const { at: writtenAt, slices } = JSON.parse(readFileSync(settled, "utf8")) as { at: number; slices: number };
  expect(slices, diagnostics(run)).toBe(15);
  const charges = run.events.filter(e => e.direction === "in" && e.message.type === "charge"
    && e.message.bytes === 4096 && e.at >= stop!.at && e.at <= writtenAt);
  expect(charges.length, diagnostics(run)).toBeGreaterThanOrEqual(15);
  for (const charge of charges) expect(chargeAck(run, charge.message)?.message.granted, diagnostics(run)).toBe(true);
  const final = run.events.filter(e => e.direction === "in" && e.message.final === true);
  expect(final.map(e => e.message.outcome)).toEqual(["sealed"]);
  expect(final[0]!.at).toBeGreaterThanOrEqual(writtenAt);
  const text = indexText().join(" ");
  for (let id = 0; id <= 1; id++) expect(text, diagnostics(run)).toContain(`fixture backup preference ${id}`);
  await stopped;
}, 300_000);

it.skip("W2 ladder: a real synchronous exit-seal checkpoint blocked 40 s after io-stop ends in FINAL", async () => {
  const marker = join(DATA_DIR, "seal-checkpoint-blocked");
  const { controller, run, io } = await dirtyIdleStart(140_000, `
    walTestHooks.checkpoint = (db, mode) => {
      if (sealing && mode === "TRUNCATE" && !globalThis.delayed) {
        globalThis.delayed = true;
        writeFileSync(${JSON.stringify(marker)}, String(Date.now()));
        block(40_000);
      }
      return db.prepare("PRAGMA wal_checkpoint(" + mode + ")").get();
    };
  `);
  fixture.preload = "";
  state.idle = false;
  say(1);
  await waitFor(() => expect(run.exited, diagnostics(run)).toBeDefined(), 240_000);
  console.log("[W2 ladder production IPC]", formatTrace(run.events));
  expect(sameReceipt(controller, io, run), diagnostics(run)).toEqual(finalExit);
  const stop = event(run, "out", "io-stop")!;
  const receipt = run.events.find(e => e.direction === "in" && e.message.final === true)!;
  const blockedAt = existsSync(marker) ? Number(readFileSync(marker, "utf8")) : Number.NaN;
  expect({
    blockedAfterStop: Boolean(stop) && blockedAt >= stop.at,
    survivedBlock: receipt.at - blockedAt >= 39_000,
    outcome: receipt.message.outcome,
  }).toEqual({ blockedAfterStop: true, survivedBlock: true, outcome: "sealed" });
  await waitFor(() => expect(status()).toEqual(["complete", "complete"]), 65_000);
}, 420_000);

it.skip("W8 ladder: the exit seal's synchronous PASSIVE checkpoint makes disk progress well past the quiet window", async () => {
  const marker = join(DATA_DIR, "inside-seal-checkpoint");
  fixture.library = slowCheckpointLibrary(marker);
  const { controller, run, io } = await dirtyIdleStart(140_000, `
    walTestHooks.checkpoint = (db, mode) => {
      if (sealing && mode === "PASSIVE" && !globalThis.delayed) {
        globalThis.delayed = true;
        writeFileSync(${JSON.stringify(marker)}, String(Date.now()));
      }
      return db.prepare("PRAGMA wal_checkpoint(" + mode + ")").get();
    };
  `);
  fixture.preload = "";
  fixture.library = "";
  state.idle = false;
  const firstWrite = statSync(dbFile, { bigint: true }).mtimeNs;
  say(1);
  await waitFor(() => expect(run.exited, diagnostics(run)).toBeDefined(), 400_000);
  console.log("[W8 ladder production IPC]", formatTrace(run.events));
  expect(sameReceipt(controller, io, run), diagnostics(run)).toEqual(finalExit);
  const stop = event(run, "out", "io-stop")!;
  const receipt = run.events.find(e => e.direction === "in" && e.message.final === true)!;
  const slowedAt = existsSync(marker) ? Number(readFileSync(marker, "utf8")) : Number.NaN;
  expect({
    slowedAfterStop: Boolean(stop) && slowedAt >= stop.at,
    survivedQuiet: receipt.at - slowedAt >= 75_000,
    diskMoved: statSync(dbFile, { bigint: true }).mtimeNs > firstWrite,
    outcome: receipt.message.outcome,
  }).toEqual({ slowedAfterStop: true, survivedQuiet: true, diskMoved: true, outcome: "sealed" });
}, 560_000);

// (the thread's checkpoint row rolls forward with each new capture, so exactly-once counts message rows: id without the checkpoint: prefix)
const messageRows = (all: { id: string; version: number }[]) => all.filter(row => !row.id.startsWith("checkpoint:"));
// :39980 preserves the restart cut and removes the retired no-work-while-idle rule.
it("W-RESTART-IDLE: an owed capture lands exactly once after an idle restart", async () => {
  state.idle = true;
  say(0);
  expect(meter()).toBe(true);
  const options = { startHoldMs: 0, modelDirectory, manifest: state.manifest, wasmIdleExitMs: 3_000 };
  state.live = new MemoryWorkerController(options);
  const release = state.live.holdForTurn();
  try {
    state.live.start();
    await sleep(2_500);
    expect({ jobs: status().length, captured: status().filter(s => s === "complete").length }).toEqual({ jobs: 1, captured: 0 });
    await state.live.stop();
  } finally {
    release();
  }
  expect({ jobs: status().length, captured: status().filter(s => s === "complete").length }).toEqual({ jobs: 1, captured: 0 });
  const earlierHelpers = fixture.children.length;
  state.live = new MemoryWorkerController(options);
  state.live.start();
  await waitFor(() => expect(fixture.children).toHaveLength(earlierHelpers + 1), 75_000);
  const run = fixture.children[earlierHelpers]!;
  await indexed(run);
  await sleep(2_000);
  expect({
    idle: state.idle, helpers: fixture.children.length - earlierHelpers, jobs: status(),
    results: run.events.filter(e => e.direction === "in" && e.message.type === "index-result").length,
  }, "the restarted idle controller lands the owed receipt once").toEqual({
    idle: true, helpers: 1, jobs: ["complete"], results: 1,
  });
  state.idle = false;
  // (active-only control, OPUS/FABLE 37ec40e7da H1: message 1, said on this active minute with no idle span or restart before its
  // capture, indexes as this many message rows; the capture that was pending across the idle quit and restart must index as the same)
  say(1);
  await waitFor(() => {
    expect(status(), diagnostics(run)).toEqual(["complete", "complete"]);
    expect(messageRows(entryRows(1)).length, diagnostics(run)).toBeGreaterThan(0);
  }, 75_000);
  await sleep(2_000);
  const control = messageRows(entryRows(1)).length;
  const pending = messageRows(entryRows(0));
  expect({ count: pending.length, doubled: pending.filter((row, i, all) => all.findIndex(r => r.id === row.id) !== i) },
    `exactly once: the capture pending across the idle quit and restart indexes as many message rows as the active-only control, none in two versions ${JSON.stringify({ pending, control: entryRows(1) })}`).toEqual({ count: control, doubled: [] });
}, 150_000);

// R-A and R-B retain the seal/restart cuts under :39980 with the current charged checkpoint.
const finals = (runs: Run[]) => runs.flatMap(r => r.events).filter(e => e.direction === "in" && e.message.final === true);
async function holdExit(leaveBeforeExit: boolean, beforeSeal = false) {
  const marker = join(DATA_DIR, "exit-checkpoint-entered");
  const release = join(DATA_DIR, "exit-checkpoint-release");
  const controller = start({ preload: preload(`
    const hold = () => {
      writeFileSync(${JSON.stringify(marker)}, "");
      while (!existsSync(${JSON.stringify(release)})) block(10);
    };
    ${beforeSeal ? `
    MemoryIndex.prototype.prepareExit = function () { hold(); return prepare.call(this); };
    ` : `
    walTestHooks.checkpoint = (db, mode) => {
      if (sealing && !existsSync(${JSON.stringify(marker)})) hold();
      return db.prepare("PRAGMA wal_checkpoint(" + mode + ")").get();
    };
    `}
  `) });
  const run = await firstRun();
  await indexed(run);
  const rows = entryRows(0);
  expect(messageRows(rows).length, diagnostics(run)).toBeGreaterThan(0);
  const io = accepted(controller);
  state.idle = leaveBeforeExit;
  writeFileSync(ASK_IDLE_EXIT, "");
  await waitFor(() => expect(event(run, "out", "idle-exit"), diagnostics(run)).toBeDefined(), 30_000);
  await waitFor(() => expect(existsSync(marker), diagnostics(run)).toBe(true));
  await sleep(10_000);
  const charge = run.events.find(e => e.direction === "in" && e.message.type === "charge" && e.message.purpose === "exit-seal");
  if (beforeSeal) {
    expect(charge, diagnostics(run)).toBeUndefined();
  } else {
    expect(charge, diagnostics(run)).toBeDefined();
    expect(chargeAck(run, charge!.message)?.message.granted, diagnostics(run)).toBe(true);
  }
  expect({ finals: finals([run]), exited: run.exited, rows: entryRows(0) }, diagnostics(run))
    .toEqual({ finals: [], exited: undefined, rows });
  return { controller, run, rows, io, release };
}

it.each([
  ["R-A", true], ["R-A paid-before-flip", false],
] as const)("%s: the held checkpoint seals once during idle", async (_name, leaveBeforeExit) => {
  const { controller, run, rows, io, release } = await holdExit(leaveBeforeExit);
  state.idle = true;
  state.clockOffset += 60_000;
  writeFileSync(release, "");
  await waitFor(() => expect(run.exited, diagnostics(run)).toBeDefined(), 120_000);
  await sleep(3_000);
  expect({
    receipt: sameReceipt(controller, io, run),
    finals: finals(fixture.children).map(e => e.message.outcome),
    rows: entryRows(0), jobs: status(),
  }, diagnostics(run)).toEqual({ receipt: finalExit, finals: ["sealed"], rows, jobs: ["complete"] });
}, 260_000);

it("R-B: Quit with a seal pending, then the restarted idle helper lands the next capture and FINAL once", async () => {
  const { createGracefulShutdown } = await import("../graceful-shutdown.ts");
  const { resetServerQuitForTest } = await import("../quit-latch.ts");
  const { controller, run, rows } = await holdExit(true, true);
  let workerAtQuit: Run["exited"];
  const shutdown = createGracefulShutdown({
    cleanup: [() => controller.stop()],
    exit: () => { workerAtQuit = run.exited; },
  });
  try {
    shutdown();
    await waitFor(() => expect(workerAtQuit?.signal, diagnostics(run)).toBe("SIGKILL"), 60_000);
    expect(finals([run]), diagnostics(run)).toEqual([]);
  } finally {
    resetServerQuitForTest();
  }
  unlinkSync(ASK_IDLE_EXIT);
  fixture.preload = preload("");
  state.live = new MemoryWorkerController({ startHoldMs: 0, modelDirectory, manifest: state.manifest, wasmIdleExitMs: 3_000 });
  say(1);
  state.live.start();
  await waitFor(() => expect(fixture.children, diagnostics(run)).toHaveLength(2), 75_000);
  const next = fixture.children[1]!;
  await waitFor(() => {
    expect(status(), diagnostics(next)).toEqual(["complete", "complete"]);
    expect(event(next, "in", "index-result"), diagnostics(next)).toBeDefined();
  }, 75_000);
  writeFileSync(ASK_IDLE_EXIT, "");
  await waitFor(() => expect(next.exited, diagnostics(next)).toBeDefined(), 120_000);
  await sleep(3_000);
  const captured = messageRows(entryRows(1));
  const indexResults = (runs: Run[]) => runs.flatMap(r => r.events).filter(e => e.direction === "in" && e.message.type === "index-result").length;
  expect({
    idle: state.idle, exit: { code: next.exited?.code, signal: next.exited?.signal },
    finals: finals(fixture.children).map(e => e.message.outcome),
    rows: messageRows(entryRows(0)), captured: { count: captured.length, distinct: new Set(captured.map(row => row.id)).size },
    indexResults: { next: indexResults([next]), later: indexResults(fixture.children.slice(2)) }, jobs: status(),
  }, diagnostics(next)).toEqual({
    idle: true, exit: { code: 0, signal: null }, finals: ["sealed"], rows: messageRows(rows),
    captured: { count: messageRows(rows).length, distinct: messageRows(rows).length },
    indexResults: { next: 1, later: 0 }, jobs: ["complete", "complete"],
  });
}, 360_000);
